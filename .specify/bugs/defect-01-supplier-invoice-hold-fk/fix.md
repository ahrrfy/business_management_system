# Bug Fix: Supplier Invoice ON_HOLD Draft Recovery Blocked by Match Allocation FK (`DEFECT-01`)

- **Slug**: defect-01-supplier-invoice-hold-fk
- **Fixed**: 2027-01-02
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Cleared superseded `supplierInvoiceMatchAllocations` tied to the invoice's pre-edit `supplierInvoiceLines` inside `updateSupplierInvoiceDraft`'s transaction before replacing `supplierInvoiceLines`, while preserving immutable `supplierInvoiceMatchRuns` audit snapshots (`evidenceSnapshot` / `evidenceHash`) and resetting `supplierInvoices.status` to `"DRAFT"` (`holdReason = null`) for clean re-matching and posting.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/services/purchase/supplierInvoices.ts` | modified | Locked existing `supplierInvoiceLines` (`ORDER BY id ASC FOR UPDATE`) and deleted referencing `supplierInvoiceMatchAllocations` before `tx.delete(supplierInvoiceLines)` in `updateSupplierInvoiceDraft`. |
| `server/services/__tests__/e2eUseCaseProtocol/chain2_p2p.test.ts` | modified | Upgraded Step `2C-3` from defect-capture (`passed: false`) to full end-to-end recovery verification (`ON_HOLD` -> `updateDraft` -> `runThreeWayMatch` `EXACT` -> Maker-Checker `POST_INVOICE` -> `POSTED`, `GRNI = 0.00`, `AP Aging = 150,000.00`, `0` orphans, `0.00` Trial Balance difference). |

## Tests Added or Updated

- `server/services/__tests__/e2eUseCaseProtocol/chain2_p2p.test.ts::2C. مسارات الاستثناء` (Step `2C-3`) — verifies full recovery from `ON_HOLD` (`PRICE_TOLERANCE_EXCEEDED`) through `updateDraft`, 3-way re-match (`runNo = 2`, `EXACT`, preserving `runNo = 1` `HOLD`), Maker-Checker posting (`POSTED`), `GRNI = 0.00`, AP Aging balance `150,000.00`, zero orphans, and `0.00` statutory Trial Balance difference.

## Deviations from Assessment

None.

## Follow-ups

- Verify against live isolated MySQL 8.4.13 schema `erp_e2e_p2p_dev` alongside existing purchase/supplier-invoice test suites and `check:guards`.
