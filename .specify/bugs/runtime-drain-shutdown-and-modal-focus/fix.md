# Bug Fix: Work-Drain Promise Lifetime, Shutdown Timeout Cleanup, Unhandled Rejections, and Portaled Modal Focus Trap

- **Slug:** `runtime-drain-shutdown-and-modal-focus`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Returned `Promise<void>` via `runWithWorkDrain`, awaited `hybridOutboxStopped` and caught drain timeout before cleanup, added outer `catch` on delivery outbox cron and Express 4 handlers, and excluded external portaled overlays from `useModalFocus`.

## Files Touched
- `server/index.ts`
- `server/lib/imageStore/index.ts`
- `server/services/delivery/outboxWorker.ts`
- `server/routes/waMedia.ts`
- `server/routes/channelWebhooks.ts`
- `client/src/components/pos/useModalFocus.ts`
