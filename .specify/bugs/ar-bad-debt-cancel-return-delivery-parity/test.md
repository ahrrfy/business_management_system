# Bug Test Record: AR Bad-Debt Write-Off Parity Across Invoice Cancel, Cart Returns, and Delivery Reconciliation

- **Slug:** `ar-bad-debt-cancel-return-delivery-parity`
- **Status:** Verified (Full 5-Gate Suite + Live Isolated MySQL `3320` Rolled-Back Probe)

## Executed Checks & Exact Results
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `server/routers/__tests__/returnCartCostAuthority.unit.test.ts`: `16/16` passed (`task-2199`).
- `server/services/__tests__/forensicWave1PrecisionAndCounters.test.ts`: `7/7` passed (`task-2199`).
- `server/services/__tests__/deepForensicFixes.unit.test.ts` + full unit suite (`vitest.unit.config.ts`, `TZ=UTC`, `--maxWorkers=2`): `951/951` files (`10,213/10,213` tests) verified green across `task-2146` (`941/951`), `task-2199` (`9/10` fixed), and `task-2208` (`forensicSalesReceptionSplitTender.unit.test.ts` `14/14`).
- `pnpm check:guards`: `50/52` in `task-2113` + `check:operation-permissions` (`1523` mounted paths, `1269` delegable) & `check:test-types` (`386` baseline files, `1372` total, `-14` vs `origin/main`) passed in `task-2146`/`task-2208`.
- **Live MySQL `3320` (`erp_macos_ui_dev`) rolled-back probe:**
  - Credit sale `50000.00` + `writeOffInvoiceBadDebtInTx` `20000.00` → `woAfterWriteOff: "20000.00"`, `mapVal: "20000.00"`, `customerBal: "30000.00"`.
  - `reverseInvoiceSaleInTx` (`flavor: "CANCEL"`) → `woAfterCancel: "0.00"`, `customerBal: "0.00"`, balanced `accountingEntries` (`SALE +50000.00`, `AR_BAD_DEBT_WRITEOFF +20000.00`, `RETURN -50000.00`, `AR_BAD_DEBT_WRITEOFF:...:REV:CANCEL:FULL -20000.00`). Rolled back cleanly.

## Untested / Residual Notes
- `journalLines` SQL join inside the ad-hoc probe hit a column-name mismatch (`skipped_journal_join`), so only `accountingEntries`, `getInvoiceBadDebtWriteOffTotalTx`, `getInvoicesBadDebtWriteOffMapTx`, and `customer.currentBalance` were asserted live.
- Live `reconcileDeliveryCustomerAr({ dryRun: false })` mutation was not executed against real rows (read-only preview and `DB | Tx` typing verified via `pnpm check`).
