# Bug Fix: Decision Inbox Wiring, Missing Digital-Card Loss-Refund Spec & HR Expiry Alerts Lifecycle

- **Slug**: decision-inbox-and-hr-lifecycle-wiring
- **Fixed**: 2026-12-26
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Registered `digitalCards.lossRefund.approve` (`OPEN_ONLY`) in `shared/decisionRegistry.ts`, wired 6 high-impact operational decision sources (`cash.missedDailyCount`, `payroll.run`, `stocktake.session`, `digitalCards.lossRefund`, `hrEnterprise.penalty`, `hrEnterprise.contract`) into `DECISION_SOURCES` and `DECISION_OPERATION_PATHS`, added inline document editing (`hrEnterprise.documents.update`) and live expiry alert banners (`hrEnterprise.documents.expiryAlerts`) in `EmployeeDocumentsTab.tsx`, and wired daily HR document expiry + probation alerts into `morningPushScheduler.ts`.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `shared/decisionRegistry.ts` | modified | Registered `digitalCards.lossRefund.approve` (`OPEN_ONLY`, `/invoices/:id`). |
| `server/services/decisions/sources/operationalExtended.ts` | added | Added 6 operational decision sources for `MyWork.tsx`. |
| `server/services/decisions/index.ts` | modified | Appended `EXTENDED_OPERATIONAL_SOURCES` to `DECISION_SOURCES`. |
| `server/services/decisions/authority.ts` | modified | Registered exact catalog operation paths in `DECISION_OPERATION_PATHS`. |
| `client/src/components/hr/EmployeeDocumentsTab.tsx` | modified | Wired `hrEnterprise.documents.update` edit dialog and `hrEnterprise.documents.expiryAlerts` warning banner. |
| `server/services/morningPushScheduler.ts` | modified | Added `notifyExpiringHrDocumentsAndProbation()` and invoked it during `runMorningBriefPush()`. |

## Tests Added or Updated

- Verified via `shared/decisionRegistry.test.ts` (25 tests) and `server/services/decisions/decisionsRemediation.unit.test.ts` (25 tests).

## Local Verification

- Commands run: `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts shared/decisionRegistry.test.ts server/services/decisions/decisionsRemediation.unit.test.ts` → 50/50 passed.

## Deviations from Assessment

None.

## Follow-ups

- Verify `EmployeeDocumentsTab.tsx` and `MyWork.tsx` in full TypeScript check (`pnpm check`).
