# Bug Assessment: AR Bad-Debt Write-Off Read/Write Parity & Reversal Safety

- **Slug**: ar-bad-debt-writeoff-parity
- **Created**: 2026-12-26
- **Source**: pasted text (Forensic Audit Axis 1 — `AR_BAD_DEBT_WRITEOFF`)
- **Verdict**: valid
- **Severity**: critical

## Report (verbatim or summarized)

`writeOffInvoiceBadDebtInTx` (`server/services/commissions/badDebtWriteOff.ts:302-335`) posts `ADJUST_AR_BAD_DEBT_WRITEOFF` (`Dr LOSSES / Cr AR`) and lowers `customers.currentBalance` while leaving `invoices.status = 'PENDING'` and `paidAmount = 0`. Five downstream write mutations (`voucher/invoiceAllocation.ts`, `returnService.ts`, `sale/cancel.ts`, `sale/correct.ts`, `installment/plan.ts`, `delivery/dispatchInvoice.ts`) and multiple read queries (`saleRouter.ts`, `customerService.ts`, `customerOperationsService.ts`, `inTransitCodExposure.ts`, `reconcileDeliveryAr.ts`) ignore written-off amounts, causing double AR credits, negative customer balances on returns/cancellations, orphaned write-offs on `SUPERSEDED` invoices, or misleading unpaid totals.

## Symptom

After writing off part or all of an unpaid credit invoice, allocating a payment voucher, returning goods, cancelling/correcting the invoice, creating an installment plan, or dispatching the invoice treats the written-off balance as still collectible, double-reducing customer AR or inflating open-balance views.

## Reproduction

1. Create an unpaid credit invoice for 100,000 IQD (`customers.currentBalance = 100,000`).
2. Execute `writeOffInvoiceBadDebtInTx` for 100,000 IQD (`customers.currentBalance = 0`).
3. Allocate a receipt voucher (`allocateVoucherToInvoiceTx`) or run `returnSaleInTx` / `createPlan` / `dispatchInvoice` on that invoice: mutations proceed as if 100,000 IQD were still open, driving `customers.currentBalance` to `-100,000` or creating invalid obligations.

## Suspected Code Paths

- `server/services/commissions/badDebtWriteOff.ts:45-90,248-340` — `SUM(ABS(amount))` prevents signed reversal netting; lacks SQL subquery helper, active installment plan guard, and excess write-off reversal helper.
- `server/services/accounting/postingEngine.ts:188,410,2177` — lacks `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` (`Dr AR / Cr LOSSES`).
- `server/services/voucher/invoiceAllocation.ts:135` — `goodsRemaining` omits `getInvoiceBadDebtWriteOffTotalTx`.
- `server/services/returnService.ts:3995-4012` — drops full unrefunded return from `customers.currentBalance` without reversing any written-off portion eaten by the return/cancel/correction.
- `server/services/installment/plan.ts:154` & `server/services/delivery/dispatchInvoice.ts:819-824` — omit `getInvoiceBadDebtWriteOffTotalTx`.
- `server/routers/saleRouter.ts:198-207,2725`, `server/services/customerService.ts:1498`, `server/services/customerOperationsService.ts:198-261`, `server/services/delivery/inTransitCodExposure.ts:114`, `server/services/delivery/reconcileDeliveryAr.ts:138` — omit written-off amounts in collectible open-balance SQL (plus `UTC_DATE()` and missing `SUPERSEDED` exclusion in `customerOperationsService.ts`).

## Root Cause Hypothesis

Confidence: high. `AR_BAD_DEBT_WRITEOFF` was recorded as an `accountingEntries` `ADJUST` row and applied to `customers.currentBalance`, while only `sale/payment.ts` and `customerReceiptSettlement.ts` queried `getInvoiceBadDebtWriteOffTotalTx`. Other invoice mutations and collectible SQL queries continued computing `total - paidAmount - returnedTotal` without subtracting net `AR_BAD_DEBT_WRITEOFF` entries.

## Proposed Remediation

**Preferred**:
1. Add `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` (`Dr AR / Cr LOSSES`, `amount = -reversedAmount`) to `postingEngine.ts`, switch `getInvoiceBadDebtWriteOffTotalTx` / `getInvoicesBadDebtWriteOffMapTx` to signed `GREATEST(COALESCE(SUM(amount), 0), 0)`, guard active `installmentPlans` during write-off, and export `invoiceBadDebtWrittenOffSql` + `reverseExcessInvoiceBadDebtWriteOffInTx` from `badDebtWriteOff.ts`.
2. Subtract `getInvoiceBadDebtWriteOffTotalTx` in `invoiceAllocation.ts`, `installment/plan.ts`, and `dispatchInvoice.ts`, and call `reverseExcessInvoiceBadDebtWriteOffInTx` inside `returnService.ts` (`returnSaleInTx`, covering returns, cancellations, and `SUPERSEDED` corrections).
3. Subtract `invoiceBadDebtWrittenOffSql` across collectible open-balance SQL queries in `saleRouter.ts`, `customerReceiptSettlement.ts`, `customerService.ts`, `customerOperationsService.ts` (alongside Baghdad business date and `SUPERSEDED` exclusion), `inTransitCodExposure.ts`, and `reconcileDeliveryAr.ts` while keeping `shared/predicates/openBalance.ts` `SIGNED` mode untouched so `reconcileService.ts` preserves 1:1 parity.

**Files likely to change**:
- `server/services/accounting/postingEngine.ts`
- `server/services/commissions/badDebtWriteOff.ts`
- `server/services/voucher/invoiceAllocation.ts`
- `server/services/returnService.ts`
- `server/services/installment/plan.ts`
- `server/services/delivery/dispatchInvoice.ts`
- `server/services/customerReceiptSettlement.ts`
- `server/routers/saleRouter.ts`
- `server/services/customerService.ts`
- `server/services/customerOperationsService.ts`
- `server/services/delivery/inTransitCodExposure.ts`
- `server/services/delivery/reconcileDeliveryAr.ts`
- `server/services/__tests__/pr4CommissionsAndBadDebt.unit.test.ts`

**Tests to add or update**:
- Verify `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` balanced posting intent (`Dr AR / Cr LOSSES`, signed negative `amount`) and signed write-off SQL/TS netting parity.

## Risks & Considerations

- Do not alter `openBalanceExpr(..., "SIGNED")` in `shared/predicates/openBalance.ts`, because `reconcileService.ts:596` already nets `AR_BAD_DEBT_WRITEOFF:%` in `allocSum`.

## Open Questions

- None (policy approved by owner in `operational_lifecycle_forensic_report.md`).
