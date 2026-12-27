# Bug Assessment: Blind Close Cash Leak, Dual-Primary D6 Partitioning, UTC Query Drift, and Custody Float Math

- **Slug:** `blind-close-timezone-and-d6-partition`
- **Severity:** `HIGH`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
- `server/services/cash/cashAvailability.ts`
- `server/services/reports/anomalyWatch.ts`
- `server/services/treasury/dashboard.ts`
- `server/services/treasury/cashFlow.ts`
- `server/services/treasury/kpiTrends.ts`
- `server/services/delivery/custody.ts`
- `server/services/delivery/excessFeeRefund.ts`

## Verified Root Cause
`assertCashOutAvailable` leaked `expectedCash` to blind-count cashiers on insufficient balance errors; `anomalyWatch` D6 lacked `SIGNED` casts and parity partitioning across Dual-Primary nodes, D9 sorted CHAR lexicographically, D10/D13 and Treasury KPIs used session-timezone `CURDATE()`/`NOW()`; `delivery/custody.ts` used float math; `excessFeeRefund.ts` picked oldest `OUT` receipt.
