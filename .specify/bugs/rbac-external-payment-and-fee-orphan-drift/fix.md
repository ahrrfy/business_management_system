# Bug Fix: 2-Phase Card External Payment RBAC Gaps, HeldOrdersDrawer Fee-Only Collection & Unpinned Wave 1.3 Tables

- **Slug**: `rbac-external-payment-and-fee-orphan-drift`
- **Fixed**: 2026-12-28T13:35:00Z
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Fixed 2-phase external Card payment authorization gaps across `sales`, `delivery`, and `printPos`, added delivery-fee-only collection support to `printPosRouter.collectHeldSale` and `HeldOrdersDrawer`, enabled `stickyActions` across the remaining 8 Wave 1.3 operational tables, wired thermal HR decision printing, and normalized `fmtDate` formatting.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/trpc.ts` | modified | Added `salesExternalPaymentProcedure` (`sales=FULL` or `products>=READ` with `workorders=FULL \| reservations=FULL \| crm=FULL`) and `deliveryExternalPaymentProcedure` (`cashier`, `manager`, `sales_rep` with `store=FULL`) |
| `server/routers/saleRouter.ts` | modified | Switched `initiateExternalPayment` and `confirmExternalPayment` to `salesExternalPaymentProcedure` with `collection_only` scope enforcement |
| `server/routers/deliveryRouter.ts` | modified | Added `delivery.initiateExternalPayment`, `delivery.confirmExternalPayment`, and `delivery.invoiceFeeHeldPreflight` on `deliveryExternalPaymentProcedure`, plus `deliveryFeeTender` (`shiftId`, `channel`) on dispatch endpoints |
| `server/routers/printPosRouter.ts` & `server/services/reception/collect.ts` | modified | Extended `collectHeldSale` with `payments[]` and `includeDeliveryFeeAmount` so `print_cashier` / `PrintPOS` can collect delivery fees via Cash or Card even when product `remaining === 0` |
| `scripts/authz-inventory.mjs` & `scripts/generate-operation-permissions.mjs` | modified | Registered `salesExternalPaymentProcedure` and `deliveryExternalPaymentProcedure` in `PROCEDURES`, added `"sales.switchDeliveryMethod"` vocabulary, and regenerated `shared/operationPermissionCatalog.part*.generated.ts` |
| `client/src/components/print-pos/HeldOrdersDrawer.tsx` | modified | Supported fee-only collection (`includeDeliveryFeeAmount > 0`) and 2-phase Card proof |
| `client/src/pages/QuotationDetail.tsx` | modified | Verified `sales_rep` 2-phase Card deposit flow against `salesExternalPaymentProcedure` (`SALES_COLLECTION`) |
| `client/src/pages/SalesReturns.tsx`, `PurchaseReturns.tsx`, `CommissionRuns.tsx`, `Payroll.tsx`, `EmployeeAdvances.tsx`, `digitalCards/WalletOpsDialogs.tsx`, `client/src/components/hr/EmployeePenaltiesTab.tsx`, `client/src/components/expenses/ExpenseDesktopTable.tsx` | modified | Enabled `stickyActions: true` (or sticky action column inside `ScrollTableShell`) for `1366×768` horizontal scroll usability |
| `client/src/components/hr/EmployeePenaltiesTab.tsx` | modified | Wired `printHrDecisionThermal` 80mm thermal print button |
| `client/src/pages/WorkOrderDetail.tsx`, `WorkOrders.tsx`, `client/src/components/invoice/InvoiceHeaderCard.tsx`, `client/src/components/hr/EmployeeAdvanceRepaymentPanel.tsx` | modified | Replaced raw `String(date).slice(0, 10)` slicing with `fmtDate(...)` |

## Local Verification

- Static & guards: `pnpm check` (exit 0), `pnpm check:guards` (52/52 PASS), `node scripts/check-operation-permissions.mjs` (1568 paths verified; 1312 delegable), `pnpm check:authz` & `BASE_REF=origin/main node scripts/authz-guard-diff.mjs` (0 new violations), `python3 .specify/scripts/verify-ui-package-coverage.py` (1103/1103 PASS), `pnpm build` (exit 0).

## Deviations from Assessment

- Introduced `deliveryExternalPaymentProcedure` (`moduleProcedure(["cashier", "manager", "sales_rep"], "store", "FULL")`) instead of `deliveryCashierProcedure` on `delivery.initiateExternalPayment`, `delivery.confirmExternalPayment`, and `delivery.invoiceFeeHeldPreflight` so `sales_rep` can initiate/confirm Card delivery-fee payments during invoice dispatch/switching without expanding drawer-cash permissions.

## Follow-ups

- Execute Gate 1/2 Vitest integration verification and live browser checks (`chrome-devtools-plugin`) across `1366×768` and `1440×900` under `T025`–`T026` before `speckit.bug.test`.
