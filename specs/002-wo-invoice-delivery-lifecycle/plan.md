# Implementation Plan: Work Order & Invoice Delivery Switching/Assignment, Atomic Fee Payment & Lifecycle Reconciliation

**Branch**: `session/wo-delivery-lifecycle` | **Date**: 2026-12-28 | **Spec**: [spec.md](./spec.md)

## Summary

Enable switching in-progress and completed store-pickup work orders and invoices (`PENDING`, `PARTIALLY_PAID`, `PAID`, and `DELIVERED` `WORKORDER` invoices) to delivery—or assigning them directly to delivery—with a customer-paid delivery fee (`COUNTER`) and immediate `CASH` or `CARD` payment recorded atomically in one `withTx` transaction without cancelling or recreating the order. Simultaneously reconcile `implementation_plan.md` (Waves 1–5) against `origin/main` (`a2d370847`) and in-flight `session/erp-lifecycle-pr3` (`39c33524f`), closing remaining dead-ends (`stickyActions`, multi-receipt `excessFeeRefund`, barcode dispatch/workflow support) across disjoint milestones `M1`–`M5`.

## Technical Context

**Language/Version**: TypeScript 5.9.3, React 19.3.1, Node 24.22.3
**Primary Dependencies**: Express, tRPC v11, Drizzle ORM (`mysql2`), `decimal.js`, Vite 7, Tailwind CSS v4, Radix UI / shadcn, TanStack Table v8
**Storage**: Isolated MySQL 8.4 on `127.0.0.1:3320` (`pnpm test:db:init`), additive migration `0453_invoice_delivery_plan.sql` on `invoices`
**Testing**: Vitest 4.1 (`TZ=UTC`), `pnpm check`, `pnpm check:test-types`, `pnpm check:guards` (49 guards), `.specify/scripts/verify-ui-package-coverage.py`, and live Chrome DevTools inspection on `http://127.0.0.1:3020/`
**Target Platform**: Desktop & 15-inch Touch POS Web PWA (`1440×900`, `1366×768`), Arabic RTL (`ar-IQ-u-nu-latn`)
**Project Type**: Full-stack Enterprise ERP (Monorepo: `drizzle/`, `server/`, `shared/`, `client/`)
**Constraints**: Zero overlap with `erp-lifecycle-pr3`'s 11 claimed files; single `withTx` atomicity; canonical lock ordering; `decimal.js` money math; 1:1 UI-to-Server RBAC parity; Brand-First 80mm thermal receipts; zero `--no-verify` or `--admin`.

## Constitution Check

*Verified against `.specify/memory/constitution.md` v1.2.0:*

- [x] **Principle I (100% Zero-Omission UI Coverage)**: New `client/src/components/delivery/InvoiceDeliverySwitchDialog.tsx` registered in `specs/001-macos-sequoia-ui/package-manifest.json` (`PKG-54`, `componentInventory` `delivery` updated) in M5 and verified via `.specify/scripts/verify-ui-package-coverage.py`.
- [x] **Principle II & V (Bounded Milestones & Operational Discipline)**: 5 strictly disjoint milestones (`M1`–`M5`), zero overlap with `erp-lifecycle-pr3`, 1:1 RBAC parity, zero duplication, zero illusion loops.
- [x] **Principle III (Brand Identity & Receipts)**: New 80mm thermal fee receipt uses `printDoc` with `includeBrandHeader: true` and «مكتبة العربية» branding.
- [x] **Principle VI (Sandbox Isolation)**: Strictly inside `alroya-backup-remediation-worktrees/wo-delivery-lifecycle` on `127.0.0.1:3020` + `127.0.0.1:3320`.
- [x] **Principle VII (Multi-Gate Verification)**: `pnpm check`, `pnpm check:test-types`, `pnpm check:guards` (`check:page-size` ≤ 1200 lines), `TZ=UTC` unit & integration tests, `.specify/scripts/verify-ui-package-coverage.py`, `pnpm build`, and live Chrome DevTools verification on `127.0.0.1:3020`.

## Project Structure

### Documentation (this feature)

```text
specs/002-wo-invoice-delivery-lifecycle/
├── spec.md              # Feature specification & acceptance criteria
├── plan.md              # This implementation plan
├── data-model.md        # Schema additions, lock ordering & state invariants
├── contracts/           # API, RBAC, shift, card-proof & ledger contracts
└── tasks.md             # Disjoint milestone-ordered executable tasks
```

### Source Code (milestone ownership)

- **M1 (Foundation)**: `drizzle/schema/salesAndReturns.ts`, `drizzle/migrations/0453_invoice_delivery_plan.sql`, `drizzle/migrations/meta/_journal.json`, `scripts/ci-apply-extra-migrations.mjs`, `server/services/delivery/feeHeld.ts`, `server/services/sale/create.ts`, `client/src/lib/printing/cashierLifecycleReceipts.ts`
- **M2 (Work Orders)**: `server/services/workOrder/fulfillment.ts`, `server/services/workOrder/deliver.ts`, `server/services/workOrder/reverseDelivery.ts`, `server/services/workOrder/cancel.ts`, `server/routers/workOrderRouter.ts`, `client/src/components/workOrders/ReclassifyDeliveryDialog.tsx`, `client/src/components/workOrders/EditWorkOrderDialog.tsx`, `client/src/components/workOrders/WorkOrderDetailDialogs.tsx`, `client/src/components/delivery/DispatchDialog.tsx`, `client/src/pages/WorkOrderDetail.tsx`, `client/src/components/reception/ReceptionOrderQueue.tsx`
- **M3 (Invoices, Dispatch & 2-Phase Card RBAC)**: `server/trpc.ts`, `server/services/sale/deliverySwitch.ts`, `server/services/sale/correct.ts`, `server/services/returnService.ts`, `server/services/reception/collect.ts`, `server/services/delivery/returns.ts`, `server/services/delivery/dispatchInvoice.ts`, `server/services/delivery/dispatch.ts`, `server/services/delivery/barcodeDispatchService.ts`, `server/services/delivery/excessFeeRefund.ts`, `server/services/delivery/queries.ts`, `server/routers/saleRouter.ts`, `server/routers/deliveryRouter.ts`, `server/routers/printPosRouter.ts`, `server/routers/receptionRouter.ts`, `client/src/components/delivery/InvoiceDispatchDialog.tsx`, `client/src/components/delivery/InvoiceDeliverySwitchDialog.tsx`, `client/src/pages/DeliveryReadyForDispatchTab.tsx`, `client/src/pages/InvoiceDetail.tsx`, `client/src/pages/Invoices.tsx`, `client/src/pages/QuotationDetail.tsx`, `client/src/components/print-pos/HeldOrdersDrawer.tsx`, `client/src/components/reception/ReceptionInvoiceQueue.tsx`, `client/src/components/invoice/QuickSalesPaymentDialog.tsx`
- **M4 (R2 Tables, Print, Dates & Workflow)**: `client/src/pages/SalesReturns.tsx`, `client/src/pages/PurchaseReturns.tsx`, `client/src/pages/CommissionRuns.tsx`, `client/src/pages/Payroll.tsx`, `client/src/pages/EmployeeAdvances.tsx`, `client/src/pages/WorkOrders.tsx`, `client/src/pages/digitalCards/WalletOpsDialogs.tsx`, `client/src/components/hr/EmployeePenaltiesTab.tsx`, `client/src/components/hr/EmployeeAdvanceRepaymentPanel.tsx`, `client/src/components/expenses/ExpenseDesktopTable.tsx`, `client/src/components/invoice/InvoiceHeaderCard.tsx`, `server/services/delivery/workflow/preview.ts`, `server/services/delivery/workflow/dispatch.ts`
- **M5 (Catalog, UI Count Sync & Verification)**: `shared/operationPermissionCatalog.part1.generated.ts`, `shared/operationPermissionCatalog.part2.generated.ts`, `.specify/memory/constitution.md`, `specs/001-macos-sequoia-ui/{package-manifest.json,spec.md,plan.md,data-model.md,tasks.md}`, `vitest.unit.config.ts`, regression test suites.

**Structure Decision**: Preserve existing layered ERP architecture (`routers -> services (withTx) -> drizzle/schema`), add one new service (`server/services/sale/deliverySwitch.ts`) and one new UI dialog (`client/src/components/delivery/InvoiceDeliverySwitchDialog.tsx`), and extend existing shared fee/dispatch/receipt helpers cleanly.
