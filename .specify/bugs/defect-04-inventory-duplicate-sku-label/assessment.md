# Bug Assessment: Duplicate `(SKU) SKU` Label in `/inventory` Stock Table (`DEFECT-04`)

- **Slug**: defect-04-inventory-duplicate-sku-label
- **Created**: 2027-01-02
- **Source**: Live UI E2E Inspection of `/inventory` (`e2e_5_inv_stock.png` — `(TON-HP-85A) TON-HP-85A`)
- **Verdict**: valid
- **Severity**: medium

## Report (verbatim or summarized)

In the `/inventory` (`الأرصدة الحالية`) stock table, single-variant items whose `variantName` is empty/null or identical to `sku` (such as `TON-HP-85A`, `PAP-A4-80G`, `KIT-SCH-01`) rendered duplicate SKU strings `(TON-HP-85A) TON-HP-85A` in the `المتغيّر / رمز الصنف` column.

## Symptom

Opening `/inventory` displayed `(TON-HP-85A) TON-HP-85A` (in RTL layout: `lbl` followed by LTR `(sku)`) instead of rendering `TON-HP-85A` once. Additionally, scanning a single-variant item into `ProductScanIdentityCard` passed `variantName={variantLabel(scannedRow)}` which fell back to `scannedRow.sku`, repeating the SKU as the variant subtitle.

## Reproduction

1. Seed catalog items without distinct `variantName` / `color` / `size` (or with `variantName` matching `sku`, including whitespace/case variations).
2. Navigate to `/inventory` (`InventoryHub` -> `Inventory.tsx`).
3. Observe the `المتغيّر / رمز الصنف` column and `ProductScanIdentityCard` subtitle.

## Suspected Code Paths

- `client/src/pages/Inventory.tsx:47-49,418-425,447-465,763-768` — `variantLabel(r)` returns `variantDescriptor({ productName: "", ...r }) || r.sku`. Raw strict equality `lbl === r.sku` did not normalize surrounding whitespace or case differences between `variantName` and `sku`, and `ProductScanIdentityCard` unconditionally received `variantName={variantLabel(scannedRow)}` (which evaluates to `scannedRow.sku` when `variantDescriptor` is empty). Furthermore, `server/public` in the sandbox still held a pre-dedupe Vite bundle (`Inventory-BVXHB-YY.js`) that unconditionally concatenated `${J(t)} (${t.sku})`.

## Root Cause Hypothesis

Confidence: high. Two factors combined:
1. `server/public` was serving a stale prebuilt asset chunk (`Inventory-BVXHB-YY.js`) built prior to the `lbl === sku` check, unconditionally rendering `${variantLabel(r)} (${r.sku})`.
2. In `client/src/pages/Inventory.tsx`, SKU redundancy checking used raw case-sensitive/untrimmed `lbl === r.sku` in `exportColumns` and `stockColumns`, and omitted the redundancy guard entirely when passing `variantName` into `ProductScanIdentityCard`.

## Proposed Remediation

**Preferred**:
1. Add `isSkuRedundantLabel(label, sku)` (`!label.trim() || label.trim().toLowerCase() === sku.trim().toLowerCase()`) in `client/src/pages/Inventory.tsx` and apply it consistently across `exportColumns`, `stockColumns` (`accessorFn` and `cell`), and `ProductScanIdentityCard` (`variantName={isSkuRedundantLabel(...) ? null : ...}`).
2. Verify `python3 .specify/scripts/verify-ui-package-coverage.py` passes with `0` missing and `0` duplicated files, and rebuild `dist/public` -> `server/public` during Gate 3 live UI verification so `/inventory` renders single clean `SKU` badges with zero `(SKU) SKU` strings.

**Files likely to change**:
- `client/src/pages/Inventory.tsx`

## Risks & Considerations

- Multi-variant items with distinct `color`, `size`, or `variantName` (e.g. `أزرق / A4 (PAP-A4-BLUE)`) continue rendering `${lbl} (${sku})` unchanged.
