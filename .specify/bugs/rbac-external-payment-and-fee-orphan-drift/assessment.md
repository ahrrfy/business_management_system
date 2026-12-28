# Bug Assessment: 2-Phase Card External Payment RBAC Gaps, HeldOrdersDrawer Fee-Only Collection & Unpinned Wave 1.3 Tables

- **Slug:** `rbac-external-payment-and-fee-orphan-drift`
- **Severity:** `HIGH`
- **Status:** `Assessed (Spec Ready — Feature 002-wo-invoice-delivery-lifecycle)`

## Affected Files
- `server/trpc.ts`
- `server/routers/saleRouter.ts`
- `server/routers/deliveryRouter.ts`
- `server/routers/printPosRouter.ts`
- `server/services/reception/collect.ts`
- `client/src/components/print-pos/HeldOrdersDrawer.tsx`
- `client/src/pages/QuotationDetail.tsx`
- `client/src/pages/SalesReturns.tsx`, `PurchaseReturns.tsx`, `CommissionRuns.tsx`, `Payroll.tsx`, `EmployeeAdvances.tsx`, `WorkOrders.tsx`
- `client/src/pages/digitalCards/WalletOpsDialogs.tsx`
- `client/src/components/hr/EmployeePenaltiesTab.tsx`, `EmployeeAdvanceRepaymentPanel.tsx`
- `client/src/components/expenses/ExpenseDesktopTable.tsx`
- `client/src/components/invoice/InvoiceHeaderCard.tsx`

## Verified Root Causes
1. `saleRouter.initiateExternalPayment`/`confirmExternalPayment` uses `salesCorrectionProcedure`, which blocks `sales_rep` (`sales: READ`, `reservations: FULL`, `crm: FULL`) with `403 FORBIDDEN` when initiating card deposits in `QuotationDetail.tsx`.
2. `deliveryRouter` lacks `initiateExternalPayment`/`confirmExternalPayment` (`deliveryCashierProcedure`), blocking `print_cashier` / `reception_clerk` / `sales_rep` (`store: FULL`, `sales: NONE|READ`) from inline card delivery-fee confirmation in `InvoiceDispatchDialog`.
3. `printPosRouter.collectHeldSale` and `HeldOrdersDrawer.tsx` lack `includeDeliveryFeeAmount` / `payments[]` support when invoice product `remaining === 0` and delivery fee is due (`PrintPOS` / `print_cashier`).
4. Eight Wave 1.3 wide operational tables (`SalesReturns`, `PurchaseReturns`, `CommissionRuns`, `WalletOpsDialogs`, `Payroll`, `EmployeeAdvances`, `EmployeePenaltiesTab`, `ExpenseDesktopTable`) still allow horizontal action clipping at `1366×768`; `EmployeePenaltiesTab` lacks thermal `printHrDecisionThermal`; and 4 UI files (`WorkOrderDetail`, `InvoiceHeaderCard`, `WorkOrders`, `EmployeeAdvanceRepaymentPanel`) format dates via raw `String(date).slice(0, 10)` instead of `fmtDate`.
