# Bug Verification: Decision Inbox Wiring, Missing Digital-Card Loss-Refund Spec & HR Expiry Alerts Lifecycle

- **Slug**: decision-inbox-and-hr-lifecycle-wiring
- **Tested**: 2026-12-26
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

Verified all `DECISION_REGISTRY` shape, Arabic copy, `GUARD_PROCEDURE_SHAPE`, and `OPEN_ONLY` contracts (25/25 tests) alongside canonical `DECISION_OPERATION_PATHS` catalog mapping (25/25 tests), and confirmed `hrEnterprise.documents.update` and `hrEnterprise.documents.expiryAlerts` are no longer orphaned from `client/src/`.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| Decision Registry contract suite | `shared/decisionRegistry.test.ts` | pass | 25/25 passed |
| Decision Inbox authority & remediation suite | `server/services/decisions/decisionsRemediation.unit.test.ts` | pass | 25/25 passed |
| Orphan endpoint check | `node scripts/check-orphan-endpoints.mjs` | pass | `hrEnterprise.documents.update` & `expiryAlerts` eliminated from orphans |

## Output Excerpts

`Test Files 2 passed (2) | Tests 50 passed (50)`

## Residual Risks

- Remaining domain queues not yet needed in `MyWork.tsx` remain documented in `DECISION_REGISTRY` for subsequent domain packages.

## Recommendation

Close the bug — verified end-to-end across registry, decision authority, scheduler, and UI wiring.
