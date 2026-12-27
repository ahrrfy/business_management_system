# Bug Test Record: Blind Close Cash Leak, Dual-Primary D6 Partitioning, UTC Query Drift, and Custody Float Math

- **Slug:** `blind-close-timezone-and-d6-partition`
- **Status:** Verified (Full 5-Gate Suite + Prior Live MySQL `3320` Probes)

## Executed Checks & Exact Results
- `server/services/__tests__/pr8MultidayShiftsTreasuryCard.unit.test.ts`: `15/15` passed after updating expectation at line `382` to assert fail-closed redacted error `/رصيد الدرج غير كافٍ/` (`task-2199`).
- `server/services/__tests__/deepForensicFixes.unit.test.ts` (structural guards for `PARTITION BY MOD(CAST(s.baseSeq AS SIGNED), 2)`, `UTC_TIMESTAMP()`, no `DATE_SUB(NOW()`, and `input.redactAvailableInError !== false`): passed in full suite (`task-2146`).
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `verify-live-a11y-scenarios.mjs`: `anomaly_watch_url_date_hydration` passed (`dates=["2026-12-01","2026-12-26"]`, `task-2208`).
- Prior isolated MySQL `3320` probes (recorded before final gate run): skewed Dual-Primary `D6` (`991001..991005` vs `991800..991804`) returned `0` false gaps and deleting `991802` returned `missing: 1`; `assertCashOutAvailable` redacted balance by default.

## Untested / Residual Notes
- Production correlation ID `DbXPG3VHuN` remains unreadable from this session (located in production log `/srv/alroya/data/media/erp-runtime-v4/logs/erp-slot-3001*.log`).
- Secondary float multiplications in `server/services/delivery/custody.ts:245-247` (`Number(component.componentBaseQuantity) * Number(item.baseQuantity)`) and `server/services/workOrder/materializeInvoiceItems.ts:132` (`Math.round(Number(wo.quantity) * convFactor)`) remain untouched.
