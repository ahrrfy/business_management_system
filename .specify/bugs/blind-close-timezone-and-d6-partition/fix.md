# Bug Fix: Blind Close Cash Leak, Dual-Primary D6 Partitioning, UTC Query Drift, and Custody Float Math

- **Slug:** `blind-close-timezone-and-d6-partition`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Defaulted `redactAvailableInError` to redacted (`!== false`), updated D6 to `SIGNED` + `PARTITION BY MOD(CAST(s.baseSeq AS SIGNED), 2)`, fixed D9 numeric `ORDER BY`, switched SQL clocks to `UTC_DATE()`/`UTC_TIMESTAMP()`, moved custody return ratios to `Decimal`, and switched `excessFeeRefund.ts` lookup to `desc(receipts.id).limit(1)`.

## Files Touched
- `server/services/cash/cashAvailability.ts`
- `server/services/reports/anomalyWatch.ts`
- `server/services/treasury/dashboard.ts`
- `server/services/treasury/cashFlow.ts`
- `server/services/treasury/kpiTrends.ts`
- `server/services/delivery/custody.ts`
- `server/services/delivery/excessFeeRefund.ts`
