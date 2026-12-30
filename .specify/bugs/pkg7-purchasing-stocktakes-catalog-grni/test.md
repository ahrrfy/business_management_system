# Package 7 Test & Verification Report (`pkg7-purchasing-stocktakes-catalog-grni`)

## Commands Executed (Isolated Worktree, `TZ=UTC`)

1. `pnpm check` (TypeScript `tsc --noEmit`): **PASS (0 errors)**
2. `pnpm check:lint` (`eslint . --max-warnings 0`): **PASS (0 warnings, 0 errors)**
3. `node scripts/check-error-messages.mjs`: **PASS (`2956` raw messages <= `2957` baseline, `0` bare errors)**
4. `vitest run --config vitest.unit.config.ts` on:
   - `server/services/__tests__/couponPdfService.unit.test.ts` (**2/2 PASS**)
   - `server/services/__tests__/pkg1RbacAuth2faPrintParity.unit.test.ts` (**7/7 PASS**)
   - `server/services/__tests__/pr6DeliveryConsignmentProduction.unit.test.ts` (**6/6 PASS**)
   - Total: **15/15 PASS**

## Verified Remediations

- Three-way match & goods receipts use latest non-`HOLD` `runNo`; invoice reversal preserves `purchaseOrderId`.
- Supplier deactivation unblocked from false per-PO AP sums; split-PO requisition `allocCap` clamping fixed; `SHORT_CLOSE` subtracts `returnedBaseQuantity` and ignores `HOLD`.
- Stocktakes exclude `recountStatus = 'PENDING'` from counted lines, restrict unknown scan additions to active units/variants/products, allow post-close `DISMISS`, and auto-clean pending unknown scans/recounts on approve/cancel.
- Catalog Arabic-Indic/Persian digit folding restored; consignment `splitBaseUnit` blocked; product import opening-mode & positive cost guards enforced.
- Consignment null-branch write/void, `isOwner`, `unitShareSnapshot` redaction, and `CONSIGNMENT_PAYABLE` activity fixed.
- Promotions V2 below-cost bypasses closed (`ALL`, `update`, `reactivate`); coupons affiliate commission & Baghdad bounce-back dates fixed; cost/profit fields redacted on `crm.coupons.programs`, `priceWaves.scopeCount`, `catalogRouter`, and `globalSearch` POs.
- Cost revaluation syncs parent bundles; `costWaveService` exposes owner final approval in `AWAITING_MINE`; `transferService` and `globalSearch` honor `isOwner` and `searchNorm`.
- Raw English `"GRNI"` UI labels localized across all 4 purchasing/reconcile files; `SupplierPaymentsGovernance.tsx` auto-drains pending refunds.
