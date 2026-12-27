# Bug Assessment: AuthZ Gate, Shutdown Attendance Drain, Iraqi Phone Import & Online-Order State Desync

- **Slug**: gates-shutdown-import-and-orphan-guard
- **Created**: 2026-12-26
- **Source**: pasted text (Forensic Audit Axes 1, 2, 5, 6)
- **Verdict**: valid
- **Severity**: high

## Report (verbatim or summarized)

1. `treasuryRouter.acceptHandoverReceipt` (`server/routers/treasuryRouter.ts:160`) uses `treasuryRead` (`level: "READ"`) instead of a `FULL` write gate (`treasuryWrite`).
2. `server/index.ts` `shutdown()` omits `await stopAndDrainAttendanceFolds()` before `closeDb({ permanent: true })`, and its dev `/@fs/` guard checks raw `req.path` before `decodeURIComponent` and omits `*.key`.
3. `server/services/import/customers.ts` and `partyIdentity.ts` match raw unnormalized `phone` against `customers.phone` only, creating duplicate customer rows (`Split AR`) when importing local Iraqi `077...` numbers for `+96477...` customers or secondary phone slots (`phone2`, `phone3`, `whatsapp`).
4. `server/services/storeAdmin/orderFulfillmentService.ts:2414-2454` promotes `onlineOrders.status` to `CONFIRMED` and clears `couponReservations.expiresAt` on `CALLED_CONFIRMED`, but reverting `contactStatus` to `NOT_CALLED`/`NO_ANSWER`/`RETRY` leaves `status = 'CONFIRMED'` and coupon reservations permanently unlocked from expiry.
5. `scripts/check-orphan-endpoints.mjs` has 4 structural blind spots (ignores nested router subfolders such as `digitalCards/*`, custom procedure builders, flattens nested router names, and restricts indentation to `2..4`).

## Symptom

Read-only treasury roles inherit default route-level handover acceptance; web shutdown can race in-flight biometric attendance folds; Excel customer imports split AR across duplicate records; reverted store call confirmations stay `CONFIRMED`; and orphan-endpoint CI checks miss nested routers.

## Reproduction

1. Inspect `treasuryRouter.ts:160` (`acceptHandoverReceipt: treasuryRead`).
2. Import an Excel sheet with `07701234567` for an existing customer stored with `+9647701234567` -> duplicate customer created.
3. Set an online order `contactStatus` to `CALLED_CONFIRMED`, then revert to `NO_ANSWER` -> `order.status` stays `CONFIRMED`.

## Suspected Code Paths

- `server/routers/treasuryRouter.ts:41,160`
- `server/index.ts:364-376,1265`
- `server/services/import/partyIdentity.ts:1-45` & `server/services/import/customers.ts:55-95`
- `server/services/couponService.ts:428-455` & `server/services/storeAdmin/orderFulfillmentService.ts:2414-2455`
- `scripts/check-orphan-endpoints.mjs:20-105`

## Root Cause Hypothesis

Confidence: high. Each path drifted from shared canonical helpers (`requireModule("treasury", "FULL")`, `stopAndDrainAttendanceFolds`, `normalizeIraqPhoneE164`/`expandIraqPhoneLookupForms`, reversible `contactStatus` transitions, and AST-generated operation catalog paths).

## Proposed Remediation

**Preferred**:
1. Upgrade `acceptHandoverReceipt` to `treasuryWrite` (`branchScopedProcedure.use(requireModule("treasury", "FULL"))`) and regenerate operation permissions.
2. Harden dev `/@fs/` middleware with `decodeURIComponent` + `*.key` deny and await `stopAndDrainAttendanceFolds()` in `server/index.ts` `shutdown()`.
3. Normalize Iraqi phones via `normalizeIraqPhoneE164` in `partyIdentity.ts` across `phone`/`phone2`/`phone3`/`whatsapp` and expand candidate queries with `expandIraqPhoneLookupForms` in `import/customers.ts`.
4. Revert unconverted `CONFIRMED` online orders (`invoiceId == null`) back to `PENDING` and restore `couponReservations.expiresAt` when `contactStatus` returns to `NOT_CALLED`/`NO_ANSWER`/`RETRY`.
5. Upgrade `scripts/check-orphan-endpoints.mjs` to handle nested subfolders, custom procedure builders, full dotted sub-router paths, and arbitrary indentation cleanly.

**Files likely to change**:
- `server/routers/treasuryRouter.ts`
- `shared/operationPermissionCatalog.part2.generated.ts`
- `server/index.ts`
- `server/services/import/partyIdentity.ts`
- `server/services/import/customers.ts`
- `server/services/couponService.ts`
- `server/services/storeAdmin/orderFulfillmentService.ts`
- `scripts/check-orphan-endpoints.mjs`
- `scripts/orphan-endpoints-baseline.json`

**Tests to add or update**:
- Unit tests verifying Iraqi phone normalization & multi-slot matching in `partyIdentity.ts` and `custodyBlindCountOperation.unit.test.ts` / `operationAssigneeCustody.unit.test.ts` parity.

## Risks & Considerations

- Keep `treasuryWrite` on `branchScopedProcedure.use(requireModule("treasury", "FULL"))` (not `treasuryManagerProcedure`) so explicit `operationPolicy` delegation to non-manager staff continues working as tested in `custodyBlindCountOperation.unit.test.ts`.

## Open Questions

- None.
