# Bug Fix: AR Bad-Debt Write-Off Read/Write Parity & Reversal Safety

- **Slug**: ar-bad-debt-writeoff-parity
- **Fixed**: 2026-12-26
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Added balanced `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` (`Dr AR / Cr LOSSES`), switched write-off aggregations to signed `GREATEST(COALESCE(SUM(amount), 0), 0)`, guarded active installment plans during write-off, wired automatic excess write-off reversal on returns/cancellations/corrections, and subtracted written-off amounts across all remaining write mutations and collectible read queries.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/services/accounting/postingEngine.ts` | modified | Added `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` (`Dr AR / Cr LOSSES`). |
| `server/services/commissions/badDebtWriteOff.ts` | modified | Exported `invoiceBadDebtWrittenOffSql` & `reverseExcessInvoiceBadDebtWriteOffInTx`, switched to signed `SUM`, guarded active `installmentPlans`. |
| `server/services/voucher/invoiceAllocation.ts` | modified | Subtracted `getInvoiceBadDebtWriteOffTotalTx` from `goodsRemaining`. |
| `server/services/returnService.ts` | modified | Reversed excess `AR_BAD_DEBT_WRITEOFF` on return, cancellation, and `SUPERSEDED` correction. |
| `server/services/installment/plan.ts` | modified | Subtracted `getInvoiceBadDebtWriteOffTotalTx` from `outstanding`. |
| `server/services/delivery/dispatchInvoice.ts` | modified | Subtracted `getInvoiceBadDebtWriteOffTotalTx` from `remaining`. |
| `server/services/customerReceiptSettlement.ts` | modified | Replaced `SUM(ABS(...))` with `invoiceBadDebtWrittenOffSql`. |
| `server/routers/saleRouter.ts` | modified | Subtracted `invoiceBadDebtWrittenOffSql` in `INVOICE_GOODS_OPEN_BALANCE` and aligned `summary.dueAmount`. |
| `server/services/customerService.ts` | modified | Subtracted `invoiceBadDebtWrittenOffSql` in customer recent invoices `remainingAmount`. |
| `server/services/customerOperationsService.ts` | modified | Subtracted `invoiceBadDebtWrittenOffSql`, switched `UTC_DATE()` to Baghdad business day, and excluded `SUPERSEDED`. |
| `server/services/delivery/inTransitCodExposure.ts` | modified | Subtracted `invoiceBadDebtWrittenOffSql` in `invRemaining`. |
| `server/services/delivery/reconcileDeliveryAr.ts` | modified | Subtracted `invoiceBadDebtWrittenOffSql` in candidate filter. |
| `server/services/__tests__/pr4CommissionsAndBadDebt.unit.test.ts` | modified | Verified `ADJUST_AR_BAD_DEBT_WRITEOFF` and `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` balanced posting intents. |

## Tests Added or Updated

- `server/services/__tests__/pr4CommissionsAndBadDebt.unit.test.ts::validates balanced ADJUST_AR_BAD_DEBT_WRITEOFF and REVERSAL posting intents on LOSSES / AR` — pins balanced posting engine contract.

## Local Verification

- Commands run: `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/pr4CommissionsAndBadDebt.unit.test.ts shared/predicates/openBalance.test.ts` → 49/49 passed.

## Deviations from Assessment

None.

## Follow-ups

- Include full `pnpm check` and `pnpm check:guards` verification in Phase 1 completion gate.
