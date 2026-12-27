# Bug Fix: AuthZ Gate, Shutdown Attendance Drain, Iraqi Phone Import & Online-Order State Desync

- **Slug**: gates-shutdown-import-and-orphan-guard
- **Fixed**: 2026-12-26
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Upgraded `treasuryRouter.acceptHandoverReceipt` to `treasuryWrite` (`FULL` module gate), wired `stopAndDrainAttendanceFolds()` and URI-decoded dev `/@fs/` `*.key` hardening in `server/index.ts`, normalized Iraqi phones across all 4 phone slots in `partyIdentity.ts`/`import/customers.ts`, made unconverted `CALLED_CONFIRMED` online order confirmations reversible with restored coupon reservation expiry windows, and upgraded `scripts/check-orphan-endpoints.mjs` to full dotted catalog paths.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/routers/treasuryRouter.ts` | modified | Added `treasuryWrite` (`FULL`) and moved `acceptHandoverReceipt` off `treasuryRead`. |
| `shared/operationPermissionCatalog.part2.generated.ts` | modified | Regenerated catalog (`level: "FULL"`, `procedure: "treasuryWrite"`). |
| `docs/authz/endpoint-inventory.*` | modified | Refreshed static AuthZ inventory (`WRITE_WITH_READ_LEVEL_GATE` reduced 19 -> 18). |
| `server/index.ts` | modified | Added `decodeURIComponent` + `*.key` dev `/@fs/` check and `await stopAndDrainAttendanceFolds()` in `shutdown()`. |
| `server/services/import/partyIdentity.ts` | modified | Normalized Iraqi phone numbers via `normalizeIraqPhoneE164` across `phone/phone2/phone3/whatsapp`. |
| `server/services/import/customers.ts` | modified | Expanded candidate phone lookups with `expandIraqPhoneLookupForms` across all 4 customer phone columns. |
| `server/services/couponService.ts` | modified | Added `unconfirmCouponReservationForOnlineOrder`. |
| `server/services/storeAdmin/orderFulfillmentService.ts` | modified | Reverted unconverted `CONFIRMED` status to `PENDING` and restored coupon expiry window on `NOT_CALLED`/`NO_ANSWER`/`RETRY`. |
| `scripts/check-orphan-endpoints.mjs` & `scripts/orphan-endpoints-baseline.json` | modified | Switched orphan detection to AST-generated dotted catalog paths, eliminating all 4 regex blind spots. |
| `server/services/import/__tests__/partyIdentity.unit.test.ts` | added | Unit tests for Iraqi phone normalization and multi-slot customer matching. |

## Tests Added or Updated

- `server/services/import/__tests__/partyIdentity.unit.test.ts` — pins Iraqi phone normalization and multi-slot matching.

## Local Verification

- Commands run: `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/custodyBlindCountOperation.unit.test.ts server/services/__tests__/operationAssigneeCustody.unit.test.ts server/services/import/__tests__/partyIdentity.unit.test.ts` → 44/44 passed.

## Deviations from Assessment

None.

## Follow-ups

- Include `pnpm check` and `pnpm check:guards` in final gate.
