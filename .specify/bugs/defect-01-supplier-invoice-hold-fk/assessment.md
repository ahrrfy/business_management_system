# Bug Assessment: Supplier Invoice ON_HOLD Draft Recovery Blocked by Match Allocation FK (`DEFECT-01`)

- **Slug**: defect-01-supplier-invoice-hold-fk
- **Created**: 2027-01-02
- **Source**: E2E Use-Case Protocol Chain 2 (`chain2_p2p.test.ts` Step `2C-3`)
- **Verdict**: valid
- **Severity**: critical

## Report (verbatim or summarized)

When a 3-way match (`runThreeWayMatch`) places an unposted supplier invoice draft into `ON_HOLD` (for example `PRICE_TOLERANCE_EXCEEDED`), it writes `supplierInvoiceMatchAllocations` rows referencing `supplierInvoiceLines.id` via `fk_supplier_match_alloc_invoice_line` (no `ON DELETE CASCADE`). When a manager subsequently calls `supplierInvoiceApproval.updateDraft` (`updateSupplierInvoiceDraft`) on that unposted (`DRAFT` / `ON_HOLD` / `MATCHED`) invoice to correct the unit price or quantity, `tx.delete(supplierInvoiceLines)` fails with MySQL `ER_ROW_IS_REFERENCED_2` (errno 1451), trapping the invoice in `ON_HOLD` permanently.

## Symptom

Calling `supplierInvoiceApproval.updateDraft` on any unposted supplier invoice that has undergone at least one 3-way match run (`ON_HOLD` or `MATCHED`) throws `ER_ROW_IS_REFERENCED_2: Cannot delete or update a parent row: a foreign key constraint fails (... CONSTRAINT fk_supplier_match_alloc_invoice_line FOREIGN KEY (supplierInvoiceLineId) REFERENCES supplierInvoiceLines (id))`. Although transaction rollback prevents orphaned rows or GL drift, the supplier invoice cannot be edited to recover from `ON_HOLD`.

## Reproduction

1. Create a PO (`10 × 15,000.00 = 150,000.00 IQD`) and receive the full GRN (`10` units).
2. Create or update an active unposted supplier invoice draft with mismatched unit price (`10 × 16,500.00 = 165,000.00 IQD`).
3. Execute `supplierInvoiceApproval.runThreeWayMatch` — invoice transitions to `ON_HOLD` with `holdCodes = ["PRICE_TOLERANCE_EXCEEDED"]` and `supplierInvoiceMatchAllocations` rows linked to `supplierInvoiceLines.id`.
4. Call `supplierInvoiceApproval.updateDraft` to correct the price to `15,000.00 IQD`: MySQL aborts at `tx.delete(supplierInvoiceLines)` with `ER_ROW_IS_REFERENCED_2`.

## Suspected Code Paths

- `server/services/purchase/supplierInvoices.ts:1026-1072` (`updateSupplierInvoiceDraft`) — resets `supplierInvoices.status = "DRAFT"` and `holdReason = null`, then deletes `supplierInvoiceLines` directly without first clearing `supplierInvoiceMatchAllocations` referencing those pre-edit unposted draft lines.
- `drizzle/schema/purchasesAndAp.ts:1268-1273` (`fk_supplier_match_alloc_invoice_line`) — intentionally omits `ON DELETE CASCADE` to protect posted invoice line lineage, while `supplierInvoiceMatchRuns` (`evidenceSnapshot` + `evidenceHash`) stores the immutable JSON snapshot of every historical match run.
- `drizzle/schema/purchasesAndAp.ts:1350-1354` (`fk_supplier_invoice_approval_match`) — `supplierInvoiceApprovalRequests.matchRunId` references `supplierInvoiceMatchRuns.id` without `ON DELETE CASCADE`, meaning `supplierInvoiceMatchRuns` rows themselves must remain intact as immutable audit records.

## Root Cause Hypothesis

Confidence: high. `updateSupplierInvoiceDraft` explicitly allows editing active unposted invoices in `["DRAFT", "ON_HOLD", "MATCHED"]` (guarded against `POSTED`/`REVERSED` invoices and `PENDING` approval requests), and replaces `supplierInvoiceLines` with the revised draft lines while resetting `status` to `"DRAFT"` and `holdReason` to `null`. However, it omitted deleting the superseded `supplierInvoiceMatchAllocations` rows pointing to the old `supplierInvoiceLines.id`s, triggering `fk_supplier_match_alloc_invoice_line`.

## Proposed Remediation

**Preferred**:
1. Inside `updateSupplierInvoiceDraft`'s transaction in `server/services/purchase/supplierInvoices.ts` (after all unposted `["DRAFT", "ON_HOLD", "MATCHED"]`, version, branch, period, and no-pending-approval guards have passed), lock the invoice's existing `supplierInvoiceLines` (`ORDER BY id ASC FOR UPDATE`) and delete any `supplierInvoiceMatchAllocations` whose `supplierInvoiceLineId` belongs to those lines before deleting and re-inserting `supplierInvoiceLines`.
2. Preserve `supplierInvoiceMatchRuns` rows untouched so:
   - Historical `HOLD` match runs and their `evidenceSnapshot` / `evidenceHash` remain intact in the audit trail (`runNo = 1` `HOLD`, followed by `runNo = 2` `EXACT`), and
   - `fk_supplier_invoice_approval_match` on any previously rejected/withdrawn approval requests is never violated.
3. Upgrade `server/services/__tests__/e2eUseCaseProtocol/chain2_p2p.test.ts` Step `2C-3` to exercise the complete business recovery lifecycle: `ON_HOLD` (`16,500 > 15,000`) -> `updateDraft` (`15,000.00`) -> `runThreeWayMatch` (`EXACT`, `runNo = 2`) -> Maker-Checker `POST_INVOICE` approval -> `POSTED`, `GRNI = 0.00`, `AP Aging = 150,000.00`, `0` orphans, and `0.00` Trial Balance difference.

**Files likely to change**:
- `server/services/purchase/supplierInvoices.ts`
- `server/services/__tests__/e2eUseCaseProtocol/chain2_p2p.test.ts`

## Risks & Considerations

- Posted (`POSTED`) and reversed (`REVERSED`) invoices remain strictly rejected at `supplierInvoices.ts:897` (`!["DRAFT", "ON_HOLD", "MATCHED"].includes(invoice.status)`), so `purchaseReturns` / `purchaseReturnRequests` (`fk_pri_match_alloc` / `fk_prri_match_alloc`, which only exist on `POSTED` invoices) can never be affected.
- Replaying an old pre-edit `matchKey` in `runThreeWayMatchInTx` safely rejects with `CONFLICT` because `existingAllocations` no longer matches incoming post-edit line allocations.
