# Bug Fix: DEFECT-02 — MySQL Pool Session Timezone Skew Under `@@global.time_zone = SYSTEM`

- **Slug:** `defect-02-mysql-pool-utc-session`
- **Status:** Applied on `session/e2e-use-case-protocol` (Isolated Sandbox)

## Changes Applied
1. Added `applyConnectionUtcTimezone(conn: unknown)` in `server/db.ts` using `mysql2`'s callback-based `rawConn.query("SET time_zone = '+00:00'", cb)` pattern (matching `applyConnectionStatementTimeout` so `mysql2`'s non-Promise `Query` return object never triggers `.then()`/`.catch()` exceptions and errors log structured `"db.set_utc_time_zone_failed"` warnings).
2. Updated `createDb(url)` in `server/db.ts` to unconditionally register `pool.on("connection", (conn) => { applyConnectionUtcTimezone(conn); applyConnectionStatementTimeout(conn, statementTimeoutMs); })` so every newly opened physical MySQL connection queues `SET time_zone = '+00:00'` at the head of its command queue before any application or Drizzle query runs, regardless of `DB_STATEMENT_TIMEOUT_MS` / `NODE_ENV`.
3. Added unit + opt-in live-pool verification in `server/__tests__/dbPoolTimezone.unit.test.ts` (registered in `vitest.unit.config.ts`).

## Files Touched
- `server/db.ts`
- `server/__tests__/dbPoolTimezone.unit.test.ts`
- `vitest.unit.config.ts`
