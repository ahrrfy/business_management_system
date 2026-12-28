# Bug Test Record: 2-Phase Card External Payment RBAC Gaps, HeldOrdersDrawer Fee-Only Collection & Unpinned Wave 1.3 Tables

- **Slug:** `rbac-external-payment-and-fee-orphan-drift`
- **Status:** verified (Gate 1 `9/9` PASS + Gate 2 `Shard 1 PASS`, `Shard 2 PASS`, `Challenger live browser/RBAC PASS`)

## Executed Checks & Exact Results (`GATE_RESULT.md` & Gate 2 Sign-Off)
- `pnpm check` (`tsc --noEmit`): exit `0` (`Node.js 24.22.3: version, Brotli and authentication crypto verified`).
- `pnpm check:test-types`: exit `0` (`386 ملفّ ضمن خطّ الأساس · 1372 إجمالاً`).
- `pnpm check:guards`: exit `0` (`52/52` guards passed in `34.0s`).
- `node scripts/check-page-size.mjs`: exit `0` (`0 صفحة ضمن خطّ الأساس`, threshold `1200` non-empty/non-comment lines).
- `python3 .specify/scripts/verify-ui-package-coverage.py`: exit `0` (`1103/1103` UI files covered across 74 bounded micro-packages, `0` missing/duplicates/phantoms).
- `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts`: exit `0` (`964/964` files / `10355/10355` tests passed, including `pr8bFunctionalPrintGaps.unit.test.tsx` `6/6` PASS and `deliveryFeeSwitchAndReceipt.unit.test.ts` `3/3` PASS).
- `TZ=UTC node ./node_modules/vitest/vitest.mjs run server/services/__tests__/woInvoiceDeliveryLifecycle.test.ts`: exit `0` (`1/1` file / `8/8` tests passed, verifying 4-role 2-phase external card RBAC across `reception_clerk`, `retail_cashier`, `print_cashier`, `sales_rep`, `PrintPOS` `collectHeldSale` fee-only collection when `remaining === 0`, and `sales.invoiceFeeHeldPreflight` RBAC across `reception_clerk` [`WORKORDER` 200 / `RETAIL` 403] and `sales: FULL + store: NONE` [both 200]).
- **13-file Related Integration Batch** (`TZ=UTC`, isolated MySQL `127.0.0.1:3320`): exit `0` (`13/13` files / `163/163` tests passed, including `posExternalPayment.test.ts`, `posPaymentFailClosedApi.test.ts`, `posReceptionPaymentFailClosedApi.test.ts`, `deliveryWorkflowDispatch.test.ts` [`40/40`]).
- `pnpm build`: exit `0` (Web ERP `698 files`, Storefront `105 files`, Server `dist/index.js`, HR Bridge `27/27`).
- **Gate 2 Live Browser, RBAC & Accessibility Verification:** `Shard 1 PASS`, `Shard 2 PASS`, `Challenger live browser/RBAC PASS` (`127/127` a11y snapshots; live Flow A/B/C/D1/D2/RBAC PASS across roles, sticky action columns, thermal HR penalty printing, and `fmtDate` formatting).
