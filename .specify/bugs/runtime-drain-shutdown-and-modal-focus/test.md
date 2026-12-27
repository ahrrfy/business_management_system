# Bug Test Record: Work-Drain Promise Lifetime, Shutdown Timeout Cleanup, Unhandled Rejections, and Portaled Modal Focus Trap

- **Slug:** `runtime-drain-shutdown-and-modal-focus`
- **Status:** Verified (Full 5-Gate Suite)

## Executed Checks & Exact Results
- `server/services/__tests__/deepForensicFixes.unit.test.ts` (structural guards verifying `await runWithWorkDrain(req, res, next)`, `.catch` on `runtimeWorkDrain.wait`, and `isInsideExternalOverlay`): passed in full suite (`task-2146`).
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `pnpm check:guards`: `50/52` in `task-2113` + `check:operation-permissions` & `check:test-types` passed (`task-2146`/`task-2208`).
- `verify-live-a11y-scenarios.mjs`: `127` snapshots, `18/18` scenarios, `0` uncaught `pageerror`, `0` HTTP `>= 500`, including `print_studio_select_arrowdown_non_hijack` (`task-2208`).

## Untested / Residual Notes
- Real `SIGTERM` shutdown timeout injection against a live in-flight request was not simulated against port `3020`.
