# Bug Fix: Duplicate `(SKU) SKU` Label in `/inventory` Stock Table (`DEFECT-04`)

- **Slug**: defect-04-inventory-duplicate-sku-label
- **Fixed**: 2027-01-02
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Added normalized `isSkuRedundantLabel(label, sku)` in `client/src/pages/Inventory.tsx` and applied it across `stockColumns`, `exportColumns`, and `ProductScanIdentityCard` so items whose `variantName` is empty or matches `sku` (case/whitespace-insensitively) render `sku` once instead of `(SKU) SKU`.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `client/src/pages/Inventory.tsx` | modified | Added `isSkuRedundantLabel(label, sku)` and applied trimmed, case-insensitive SKU dedupe to `stockColumns`, `exportColumns`, and `ProductScanIdentityCard`. |

## Tests Added or Updated

- Verified via `python3 .specify/scripts/verify-ui-package-coverage.py`, `tsc -p tsconfig.client.json --noEmit`, `check:guards`, and Gate 4 Playwright DOM assertion (`zero duplicate (SKU) SKU strings` on `/inventory`).

## Deviations from Assessment

None.

## Follow-ups

- Frontend Vite rebuild (`dist/public` -> `server/public`) in Gate 3 updates the served bundle so live Playwright UI inspection on `:3025/inventory` confirms zero `(SKU) SKU` duplicates.
