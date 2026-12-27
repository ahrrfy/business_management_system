# Bug Assessment: Work-Drain Promise Lifetime, Shutdown Timeout Cleanup, Unhandled Rejections, and Portaled Modal Focus Trap

- **Slug:** `runtime-drain-shutdown-and-modal-focus`
- **Severity:** `HIGH`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
- `server/index.ts`
- `server/lib/imageStore/index.ts`
- `server/services/delivery/outboxWorker.ts`
- `server/routes/waMedia.ts`
- `server/routes/channelWebhooks.ts`
- `client/src/components/pos/useModalFocus.ts`

## Verified Root Cause
`withWorkDrain` returned `void` breaking `RequestWorkScope` admission lifetime; `shutdown()` skipped DB/fold/bridge cleanup if `runtimeWorkDrain.wait` timed out and did not await `hybridImageOutboxWorker`; `outboxWorker`, `waMedia`, and `channelWebhooks` had unguarded async paths; `useModalFocus` stole focus from portaled `AppSelect`/`ConfirmHost` overlays.
