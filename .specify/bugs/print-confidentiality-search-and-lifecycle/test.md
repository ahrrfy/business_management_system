# Bug Test Record: Customer Print Confidentiality, Duplicate/Search Blindspots, Silent Drops, Raw English Leaks, and Snapshot Parity

- **Slug:** `print-confidentiality-search-and-lifecycle`
- **Status:** Verified (Full 5-Gate Suite; TS + Duplicate Channel Filter Cleaned)

## Executed Checks & Exact Results
- Fixed `printDeliveryDispatchSlip.ts` TS typing (`printedItemSummary` quantity mapping and `PrintResult` boolean normalization) and removed duplicate `orderStatusLabel` import in `orderFulfillmentService.ts`.
- Removed redundant `inArray(workOrders.receptionChannel, [...])` filter in `server/services/reception/duplicateOrders.ts` so `WALK_IN`, `PHONE`, `null`, and any future channel are all checked in duplicate preflight.
- Updated outdated pre-cleanup test expectations in:
  - `client/src/components/delivery/__tests__/shopFeeVisibility.test.ts` (`6/6` passed, `task-2199`) — confirms customer shipping label hides shop carrier fee `5,000`.
  - `client/src/lib/printing/managerBadge.test.ts` (`8/8` passed, `task-2199`).
  - `client/src/lib/printing/__tests__/extraChargesPrintTotals.test.ts` (`15/15` passed, `task-2199`).
  - `client/src/lib/printing/__tests__/onlineOrderInvoice.test.ts` (`11/11` passed, `task-2199`).
  - `client/src/lib/printing/__tests__/printExchangeReports.test.ts` (`8/8` passed, `task-2199`).
  - `server/services/__tests__/forensicSalesReceptionSplitTender.unit.test.ts` (`14/14` passed, `task-2208`) — confirms `WO-801` (`WALK_IN`) & `DRF-901` (`PHONE`) returned with no `receptionChannel` exclusion clause.
- `server/services/__tests__/deepForensicFixes.unit.test.ts`: fixed 3 fixture shapes (`DispatchSlipData`, `OnlineOrderPrintData`, `DraftTicketData`); `check:test-types` passed (`386` baseline files, `1372` total, `-14` vs `origin/main`).
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `verify-ui-package-coverage.py`: `1089/1089` files across `74` packages (`task-2208`).
- `graphify update .`: `43,189` nodes, `188,075` edges, `960` communities (`task-2208`).
- `verify-live-a11y-scenarios.mjs`: `127` snapshots, `18/18` scenarios (all 5 print previews + `print_studio` DnD + `live_receipt_preview_thermal_80mm_dom`), `0` errors (`task-2208`).

## Untested / Residual Notes
- Physical thermal printer (`ESC/POS` raster paper output) was not run in this headless Linux sandbox; preview HTML/DOM and barcode/QR SVG generation were verified.
