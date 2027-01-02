# Bug Verification: Supplier Invoice ON_HOLD Draft Recovery Blocked by Match Allocation FK (`DEFECT-01`)

- **Slug**: defect-01-supplier-invoice-hold-fk
- **Tested**: 2027-01-02
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

Verified on isolated MySQL 8.4.13 (`127.0.0.1:3325`, `erp_e2e_p2p_dev_test`, `TZ=UTC`) that `updateSupplierInvoiceDraft` cleanly clears superseded `supplierInvoiceMatchAllocations` before replacing `supplierInvoiceLines` on `ON_HOLD` / `MATCHED` drafts, preserving `supplierInvoiceMatchRuns` audit snapshots (`runNo = 1` `HOLD`), allowing 3-way re-matching (`runNo = 2` `EXACT`) and Maker-Checker `POST_INVOICE` approval (`POSTED`), clearing `GRNI` to `0.00`, posting `150,000.00 IQD` to AP Aging, and passing all 11/11 steps in `chain2_p2p.test.ts` plus 10 existing purchase/supplier-invoice suites (69/69 tests) with zero regressions.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| E2E P2P Full Recovery (`chain2_p2p.test.ts`) | `TZ=UTC TEST_DATABASE_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_p2p_dev_test" node ./node_modules/vitest/vitest.mjs run server/services/__tests__/e2eUseCaseProtocol/chain2_p2p.test.ts` | pass | 3/3 scenarios (`2A`, `2B`, `2C`), `11/11` recorded steps `passed: true`, `allPassed: true` in `chain2_p2p.json` |
| GRNI & AP Ledger Audit (`audit-grni-integrity.mjs`) | `DATABASE_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_p2p_dev_test" node scripts/audit-grni-integrity.mjs` | pass | 0 stranded GRNs, `0.00` GRNI drift, `0.00` supplier AP ledger drift |
| Purchase & Supplier Invoice Regressions (10 suites) | `TZ=UTC TEST_DATABASE_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_p2p_dev_test" node ./node_modules/vitest/vitest.mjs run server/services/purchase/supplierInvoiceDraftPolicy.test.ts server/services/__tests__/supplierInvoicesS4.test.ts server/services/__tests__/supplierInvoiceHeaderAllocationP0.test.ts server/services/__tests__/purchaseGrniPartialCloseP0.test.ts server/services/__tests__/purchaseGoodsReceiptsS3.test.ts server/services/__tests__/purchaseReturnGovernanceDb.test.ts server/services/__tests__/purchaseReturnsForensicClosure.test.ts server/services/__tests__/purchaseAutoPosting.test.ts server/services/__tests__/purchaseOrderApprovalS0.test.ts server/routers/__tests__/purchaseGovernanceS1S2.test.ts` | pass | 10/10 test files passed, 69/69 tests passed |
| TypeScript & Test Types | `NODE_OPTIONS=--max-old-space-size=8192 node ./node_modules/typescript/bin/tsc -p tsconfig.test.json --noEmit` | pass | 0 errors in `supplierInvoices.ts`, `chain2_p2p.test.ts`, and `seedLiveEvidenceAndReports.ts` |

## Output Excerpts

- `chain2_p2p.test.ts`: `Test Files 1 passed (1) | Tests 3 passed (3)` (`totalSteps: 11, allPassed: true`)
- Step `2C-3` (`chain2_p2p.json`): `عُدّلت المسودة إلى 150000.00 د.ع، واجتازت المطابقة #2 بنتيجة EXACT، وتُرحّلت الفاتورة SIN-1-20270102-00002 (POSTED)، وسيط GRNI = 0.00، أعمار الذمم الدائنة = 150000.00 د.ع، فرق ميزان المراجعة = 0.00، أيتام = 0`
- Regression suites: `Test Files 10 passed (10) | Tests 69 passed (69)`
- `audit-grni-integrity.mjs`: `نتيجة الفحص: سليم تماماً (نظام المطابقة الثلاثية متزن)`

## Residual Risks

- None. `POSTED` and `REVERSED` invoices remain strictly immutable under `updateSupplierInvoiceDraft`, and historical `supplierInvoiceMatchRuns` snapshots remain intact.

## Recommendation

Close `DEFECT-01` — verified end-to-end across P2P recovery, GRNI clearing, AP Aging, Trial Balance parity, and 69 purchase regression tests.
