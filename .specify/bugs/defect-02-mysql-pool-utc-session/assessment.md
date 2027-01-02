# Bug Assessment: DEFECT-02 — MySQL Pool Session Timezone Skew Under `@@global.time_zone = SYSTEM`

- **Slug:** `defect-02-mysql-pool-utc-session`
- **Severity:** `HIGH`
- **Status:** Assessed & Remediated (`session/e2e-use-case-protocol`, Isolated Sandbox)

## Affected Files
- `server/db.ts`

## Verified Root Cause
`buildDbPoolOptions` in `server/db.ts` configures `mysql2` with `timezone: "Z"`, which instructs the JavaScript client driver to serialize and parse `DATETIME`/`TIMESTAMP` values as UTC (`Z`), **without** issuing `SET time_zone = '+00:00'` to the MySQL server. Meanwhile, `createDb(url)` only attached a `pool.on("connection")` listener when `statementTimeoutMs > 0` (`SET SESSION max_execution_time = ...`) and never initialized the MySQL session `time_zone`.

Consequently, whenever the MySQL server ran with `@@global.time_zone = 'SYSTEM'` on a non-UTC host (e.g., `+03:00` Baghdad time), every pooled MySQL connection inherited `@@session.time_zone = 'SYSTEM'` (`+03:00`). Any server-side clock expression (`NOW()`, `CURRENT_TIMESTAMP`, `CURDATE()`, or Drizzle `DATETIME NOT NULL DEFAULT (now())` columns) stored local `+03:00` wall-clock strings, which `mysql2` (`timezone: "Z"`) subsequently read back as UTC timestamps — introducing a +3 hour future skew (`10,800s`) relative to Node `TZ=UTC` `new Date()`.
