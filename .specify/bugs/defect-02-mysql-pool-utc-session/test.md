# Bug Test Record: DEFECT-02 — MySQL Pool Session Timezone Skew Under `@@global.time_zone = SYSTEM`

- **Slug:** `defect-02-mysql-pool-utc-session`
- **Status:** Verified (Unit + Live MySQL 8.4.13 Pool on `127.0.0.1:3325` with `@@global.time_zone = SYSTEM`)

## Executed Checks & Exact Results
- `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/__tests__/dbPoolPolicy.test.ts`: `6/6` passed (`6ms`) — existing pool policy, `DB_SSL`, `max_execution_time` callback contract, and `allowPublicKeyRetrieval` tests remain green.
- `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/__tests__/dbPoolTimezone.unit.test.ts`: `3/3` unit assertions passed (`1` live-DB test cleanly skipped unless `DB_TIMEZONE_TEST_URL` is provided).
- `DB_TIMEZONE_TEST_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_protocol_test" TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/__tests__/dbPoolTimezone.unit.test.ts`: `4/4` passed (`43ms`):
  - Verified raw unconfigured control connection observes `@@global.time_zone = 'SYSTEM'` and `@@session.time_zone = 'SYSTEM'` (`+03` host skew).
  - Verified 3 concurrently acquired connections from `getDb()` / `getPool()` all observe `@@global.time_zone = 'SYSTEM'`, `@@session.time_zone = '+00:00'`, and `TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) = 0`, plus Drizzle `db.execute(sql\`SELECT @@session.time_zone\`)` returns `'+00:00'`.
  - Verified MySQL `DATETIME NOT NULL DEFAULT (now())` and `DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)` timestamps inserted via the app pool match Node `TZ=UTC` `new Date()` within `<= 1000ms`.

## Untested / Residual Notes
- `server/__tests__/dbPoolTimezone.unit.test.ts` is registered in `vitest.unit.config.ts` (`UNIT_TEST_FILES`), and the live-pool assertion gates strictly on `DB_TIMEZONE_TEST_URL` so CI unit and integration shards remain fast and isolated without calling `closeDb()` on shared pools.
