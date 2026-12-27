# Bug Assessment: Decision Inbox Wiring, Missing Digital-Card Loss-Refund Spec & HR Expiry Alerts Lifecycle

- **Slug**: decision-inbox-and-hr-lifecycle-wiring
- **Created**: 2026-12-26
- **Source**: pasted text (Forensic Audit Axes 2 & 3)
- **Verdict**: valid
- **Severity**: critical

## Report (verbatim or summarized)

1. `digitalCards.reversal.lossRefund` (`server/routers/digitalCards/reversalRouter.ts:47`) is absent from `shared/decisionRegistry.ts` while only its twin `digitalCards.lossRefund.reject` is registered.
2. Critical operational decision queues (`cash.missedDailyCount.decide`, `payroll.run.approve`, `stocktake.session.approve`, `digitalCards.lossRefund.*`, `hrEnterprise.*`, `zakatSadaqah.run.approve`) are registered in `DECISION_REGISTRY` but unwired in `DECISION_SOURCES`, hiding them from `MyWork.tsx`.
3. `client/src/components/hr/EmployeeDocumentsTab.tsx` promises automatic expiry alerts (`alertDaysBefore`) and lacks an edit action for `hrEnterprise.documents.update`, while `morningPushScheduler.ts` never calls `getExpiringDocumentsAlerts` or `getProbationAlerts`.

## Symptom

Managers/owners checking `MyWork.tsx` never see pending missed-daily-count exceptions (stalling day-close), draft payroll runs, stocktake sessions awaiting approval, or HR/Zakat/digital-card loss-refund items; and HR staff cannot edit saved employee documents or receive promised expiry/probation alerts.

## Reproduction

1. Open `shared/decisionRegistry.ts:1511` -> only `digitalCards.lossRefund.reject` exists.
2. Create a pending `cashMissedDailyCountExceptions` record -> `MyWork.tsx` (`decisions.inbox`) returns 0 items for it.
3. Open `EmployeeDocumentsTab.tsx` -> no Edit button exists, and `morningPushScheduler.ts` has 0 calls to document/probation alert services.

## Suspected Code Paths

- `shared/decisionRegistry.ts:1511`
- `server/services/decisions/index.ts:49` & `server/services/decisions/authority.ts:12`
- `client/src/components/hr/EmployeeDocumentsTab.tsx:30-355`
- `server/services/morningPushScheduler.ts:250-290`

## Root Cause Hypothesis

Confidence: high. `lossRefund` escaped `D3`'s `approve|reject|decide` regex; several domain queues were registered in `DECISION_REGISTRY` before their `DecisionSource` adapters were added; and HR document update/expiry endpoints were built on the server without completing the UI edit button and morning scheduler hook.

## Proposed Remediation

**Preferred**:
1. Register `"digitalCards.lossRefund.approve"` (`mode: "OPEN_ONLY"`, `procedure: { router: "digitalCards.reversal", name: "lossRefund" }`) in `shared/decisionRegistry.ts`.
2. Add `server/services/decisions/sources/operationalExtended.ts` wiring `cash.missedDailyCount.decide` (inline `APPROVE`/`REJECT`), `payroll.run.approve`, `stocktake.session.approve`, `digitalCards.lossRefund`, `hrEnterprise.penalty.approve`, `hrEnterprise.contract.approve`, `hrEnterprise.loan.review`, and `zakatSadaqah.run.approve` into `DECISION_SOURCES` and `DECISION_OPERATION_PATHS`.
3. Wire `hrEnterprise.documents.update` edit dialog mode + `hrEnterprise.documents.expiryAlerts` banner in `EmployeeDocumentsTab.tsx`, and wire `notifyExpiringHrDocumentsAndProbation` into `morningPushScheduler.ts`.

**Files likely to change**:
- `shared/decisionRegistry.ts`
- `server/services/decisions/sources/operationalExtended.ts`
- `server/services/decisions/index.ts`
- `server/services/decisions/authority.ts`
- `client/src/components/hr/EmployeeDocumentsTab.tsx`
- `server/services/morningPushScheduler.ts`

**Tests to add or update**:
- Verify `shared/decisionRegistry.test.ts` and `server/services/decisions/decisionsRemediation.unit.test.ts` pass with all newly wired sources and paths.

## Risks & Considerations

- Preserve exact `DECISION_SOURCE_CONTINUATIONS` contract and RBAC gates (`OWNER` for `payroll.run.approve`, `MODULE` / `MODULE_MAP` matching actual router/service gates).

## Open Questions

- None.
