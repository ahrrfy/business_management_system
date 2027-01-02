import { sql } from "drizzle-orm";
import mysql from "mysql2/promise";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyConnectionStatementTimeout,
  applyConnectionUtcTimezone,
  buildDbPoolOptions,
  closeDb,
  getDb,
  getPool,
} from "../db";
import { logger } from "../logger";

const LIVE_POOL_DB_URL = process.env.DB_TIMEZONE_TEST_URL?.trim();

describe("DEFECT-02: MySQL pool UTC session initialization", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    if (LIVE_POOL_DB_URL) {
      await closeDb();
    }
  });

  it("pins connection session time_zone to '+00:00' via callback API without touching .then/.catch", () => {
    const executedSql: string[] = [];
    const nonPromiseMysql2Query = {
      then() {
        throw new Error(
          "You have tried to call .then(), .catch(), or invoked await on the result of query that is not a promise",
        );
      },
      catch() {
        throw new Error(
          "You have tried to call .then(), .catch(), or invoked await on the result of query that is not a promise",
        );
      },
    };

    const fakeCallbackConn = {
      query(querySql: string, cb?: (err: unknown) => void) {
        executedSql.push(querySql);
        cb?.(null);
        return nonPromiseMysql2Query;
      },
    };

    expect(() => applyConnectionUtcTimezone(fakeCallbackConn)).not.toThrow();
    expect(() =>
      applyConnectionStatementTimeout(fakeCallbackConn, 0),
    ).not.toThrow();
    expect(executedSql).toEqual(["SET time_zone = '+00:00'"]);

    expect(() =>
      applyConnectionStatementTimeout(fakeCallbackConn, 25_000),
    ).not.toThrow();
    expect(executedSql).toEqual([
      "SET time_zone = '+00:00'",
      "SET SESSION max_execution_time = 25000",
    ]);
  });

  it("logs a structured warning and never throws if SET time_zone fails via callback or sync throw", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const cbError = new Error("ER_UNKNOWN_TIME_ZONE");
    applyConnectionUtcTimezone({
      query(_querySql: string, cb?: (err: unknown) => void) {
        cb?.(cbError);
        return {};
      },
    });
    expect(warnSpy).toHaveBeenCalledWith(
      { err: cbError },
      "db.set_utc_time_zone_failed",
    );

    warnSpy.mockClear();
    const syncError = new Error("socket closed during handshake");
    expect(() =>
      applyConnectionUtcTimezone({
        query() {
          throw syncError;
        },
      }),
    ).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(
      { err: syncError },
      "db.set_utc_time_zone_failed",
    );

    expect(() => applyConnectionUtcTimezone(null)).not.toThrow();
    expect(() => applyConnectionUtcTimezone({})).not.toThrow();
  });

  it("pairs client-side timezone: 'Z' parsing with session UTC initialization", () => {
    const opts = buildDbPoolOptions(
      "mysql://root:testpw@127.0.0.1:3325/erp_e2e_protocol_test",
      5,
      {},
    );
    expect(opts.timezone).toBe("Z");
  });

  it.runIf(Boolean(LIVE_POOL_DB_URL))(
    "enforces @@session.time_zone = '+00:00' and UTC DEFAULT (now()) timestamps on live MySQL pool even when @@global.time_zone is SYSTEM",
    async () => {
      const targetUrl = LIVE_POOL_DB_URL!;
      const parsed = new URL(targetUrl);
      expect(["127.0.0.1", "localhost", "::1"]).toContain(parsed.hostname);
      expect(parsed.port).not.toBe("3306");

      // 1. Control check on a raw unconfigured connection: server global time_zone is SYSTEM.
      const rawControl = await mysql.createConnection({
        uri: targetUrl,
        timezone: "Z",
      });
      try {
        const [rawRows] = await rawControl.query<mysql.RowDataPacket[]>(
          "SELECT @@global.time_zone AS globalTz, @@session.time_zone AS sessionTz, @@system_time_zone AS systemTz",
        );
        expect(rawRows[0]?.globalTz).toBe("SYSTEM");
        expect(rawRows[0]?.sessionTz).toBe("SYSTEM");
      } finally {
        await rawControl.end();
      }

      // 2. Application pool check via getDb() / getPool() (real createDb codepath).
      const prevDbUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = targetUrl;
      await closeDb();

      try {
        const db = getDb();
        expect(db).not.toBeNull();
        const pool = getPool();

        // Acquire multiple physical connections concurrently to verify every pooled connection gets UTC.
        const conns = await Promise.all([
          pool.getConnection(),
          pool.getConnection(),
          pool.getConnection(),
        ]);
        try {
          for (const conn of conns) {
            const [tzRows] = await conn.query<mysql.RowDataPacket[]>(
              "SELECT @@global.time_zone AS globalTz, @@session.time_zone AS sessionTz, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS skewSeconds",
            );
            expect(tzRows[0]?.globalTz).toBe("SYSTEM");
            expect(tzRows[0]?.sessionTz).toBe("+00:00");
            expect(Number(tzRows[0]?.skewSeconds)).toBe(0);
          }

          // Verify Drizzle db.execute sees +00:00 as well.
          const drizzleResult = await db!.execute(
            sql`SELECT @@session.time_zone AS sessionTz`,
          );
          const drizzleRows = (
            drizzleResult as unknown as [Array<{ sessionTz: string }>]
          )[0];
          expect(drizzleRows[0]?.sessionTz).toBe("+00:00");

          // 3. Verify MySQL DEFAULT (now()) and DEFAULT CURRENT_TIMESTAMP(3) match Node TZ=UTC new Date() within 1s
          // using a connection-scoped TEMPORARY TABLE (zero schema pollution, invisible to other workers).
          const probeConn = conns[0]!;
          await probeConn.query(
            "CREATE TEMPORARY TABLE __defect02_tz_probe (" +
              "id INT PRIMARY KEY AUTO_INCREMENT, " +
              "created_default_now DATETIME NOT NULL DEFAULT (now()), " +
              "created_current_ts DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)" +
              ")",
          );
          try {
            const beforeMs = Date.now();
            await probeConn.query(
              "INSERT INTO __defect02_tz_probe () VALUES ()",
            );
            const afterMs = Date.now();
            const midpointMs = (beforeMs + afterMs) / 2;

            const [probeRows] = await probeConn.query<mysql.RowDataPacket[]>(
              "SELECT created_default_now, created_current_ts FROM __defect02_tz_probe WHERE id = 1",
            );
            const defaultNowDate = new Date(probeRows[0]?.created_default_now);
            const currentTsDate = new Date(probeRows[0]?.created_current_ts);

            expect(
              Math.abs(defaultNowDate.getTime() - midpointMs),
            ).toBeLessThanOrEqual(1_000);
            expect(
              Math.abs(currentTsDate.getTime() - midpointMs),
            ).toBeLessThanOrEqual(1_000);
          } finally {
            await probeConn.query(
              "DROP TEMPORARY TABLE IF EXISTS __defect02_tz_probe",
            );
          }
        } finally {
          for (const conn of conns) {
            conn.release();
          }
        }
      } finally {
        await closeDb();
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
      }
    },
  );
});
