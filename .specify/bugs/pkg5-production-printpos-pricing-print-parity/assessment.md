# Bug Assessment: pkg5-production-printpos-pricing-print-parity

## Scope
Production, Multi-Recipe Substitutions, PrintPOS, Print Pricing Calculator, Offline Replay & Recovery, Print Studio HTML-vs-Thermal-Raster 1:1 Parity, Invoice Print Authorization, Print Audit, Barcode Verification, Barcode Labels, and Product Image Studio.

## Verified Findings (23 Total: 6 CRITICAL, 10 HIGH, 7 MEDIUM)
1. **C1 (`offlineRouter.ts`, `usePrintCustomizableLines.ts`)**: `replayPrintSale` & `replayReception.printSale` strip `discountPercent`; offline PrintPOS sends unrounded `total` with `cashRoundIQD: true` instead of collected `cashTotal`, causing walk-in upward-rounded replay failure or phantom AR debt.
2. **C2 (`printPosRouter.ts`, `invoicePrintAuthorization.ts`)**: Shiftless PrintPOS reservations (`shiftId = null`) vanish from `listHeldSales`/`getSaleByNumber` (INNER JOIN shifts) and fail `cancelHeldSale`/`correctHeldSale`/print auth with `403`.
3. **C3 (`usePrintCustomizableLines.ts`)**: PrintPOS shipping label prints gross total instead of remaining COD, mislabels `CREDIT` as `COD`, and forces `reprint = true` on first print.
4. **C4 (`printPricing/compute.ts`, `PrintPricingCalculator.tsx`)**: Duplex (`sides = 2`) treats `pagesPerCopy` as sheets, charging 2x faces and deducting 2x paper sheets for multi-page duplex documents.
5. **C5 (`offline/replayReception.ts`)**: Cashier reception offline replay with valid server-verified manager PIN (`priceApprovedBy != null`) throws `403 FORBIDDEN` because `isElevatedActor` checks only the submitting cashier's role.
6. **C6 (`production/multiRecipeProduction.ts`, `MultiRecipeMaterialsSummary.tsx`)**: Ignores `substitutionRatio`, forwards duplicate `originalVariantId` when global and per-recipe substitutions overlap, and omits `allowBundleWide` on shared materials.
7. **H1 (`printAuditRouter.ts`)**: Owner/Admin with assigned `branchId` blocked (`403`) from printing other branches' audited documents.
8. **H2 (`invoicePrintAuthorization.ts`)**: First-print check does not filter by `purpose`, blocking first `SHIPPING_LABEL`/`WAREHOUSE`/`A4` print (`409`) after thermal checkout receipt.
9. **H3 (`receiptRaster.ts`, `customPrintBlocksHtml.ts`, `receiptLayoutHtml.ts`, `workOrderRaster.ts`)**: Thermal raster drops non-default units when `showUnitCol` is false; HTML omits `signatures` block; work order raster truncates long workshop specs.
10. **H4 (`productionRouter.ts`, `ProductionDetail.tsx`)**: 7 endpoints leak raw costs/labor/WAVG to `canSeeCost: false` (`warehouse`) roles.
11. **H5 (`printPricingRouter.ts`)**: Single-branch managers can mutate global company-wide print pricing tables.
12. **H6 (`barcodeService.ts`)**: `SUPERSEDED` invoices verify as `valid: true`.
13. **H7 (`PrintPOS.tsx`, `PrintPosCheckout.tsx`, `printPosReceipt.ts`)**: `cancelEditingHeldOrder` leaks discount/payment/extra-charge state across orders; PrintPOS receipt lines ignore `discountPercent`.
14. **H8 (`HeldOrdersDrawer.tsx`, `printPosRouter.ts`)**: Collection receipts omit delivery fees and extra charges, swallow print auth errors, and default non-card cancel refunds to `"CASH"` while dropping `reference` on `SALES_CANCEL` approval.
15. **H9 (`OfflineSalesReport.tsx`)**: Fires `403` `recoveryQueue` for accountants/auditors, exposes cross-branch selector, ignores `postable === false`, and offers `RETURN` recovery to non-owners.
16. **H10 (`production/create.ts`, `cancel.ts`, `postingEngine.ts`)**: Capitalized `laborCost` increases subledger inventory without a matching GL entry (`Dr INVENTORY / Cr SALARIES`), causing permanent Subledger-vs-GL drift.
17. **M1 (`printPosRouter.ts`, `HeldOrdersDrawer.tsx`)**: Hard `LIMIT 50`, omits `PAID` invoices with unpaid extra charges, and lacks Iraqi phone / Eastern digit normalization in drawer search.
18. **M2 (`production/helpers.ts`)**: Substitutions using non-base units store `baseQuantity` in `quantity` under the non-base `productUnitId`.
19. **M3 (`PrintPricingCalculator.tsx`)**: Shows editable margin override and `"0%"` margin to `canSeeCost: false` staff.
20. **M4 (`BarcodeLabels.tsx`)**: Deactivated unit in persisted `localStorage` queue traps `isRepricing === true` permanently.
21. **M5 (`PrintPOS.tsx`, `tempPhotographers.ts`)**: Silent Branch-1 fallback (`?? 1`) for unassigned admins/owners.
22. **M6 (`PrintPosCheckout.tsx`, `PrintPOS.tsx`)**: Raw `(COD)` English string on receipts, non-CARD cash-refund leak, `F4`/`F12` shortcut collision on open drawers/pickers, and undiscounted tab badge totals.
23. **M7 (`offline/recovery.ts`, `ProductImageStudio.tsx`)**: `ON DUPLICATE KEY UPDATE` overwrites metadata on closed (`POSTED`/`DISCARDED`) recovery rows; `ProductImageStudio` fires a guaranteed `403` `autoPublishOwnCapture` query for every non-manager load.
