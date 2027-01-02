import fs from "node:fs";
import { drizzle } from "drizzle-orm/mysql2";
import mysqlCore from "mysql2";
import mysql from "mysql2/promise";
import * as schema from "../drizzle/schema";
import { logger } from "./logger";
import { runtimeWorkerCounts, webRuntimeRole } from "./lib/clusterRole";

function boundedIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export interface DbPoolPolicy {
  connectionLimit: number;
  webWorkers: number;
  mysqlMaxConnections: number;
  connectionReserve: number;
  splitBudget?: { webConnections: number; webLimit: number; auxiliary: number };
}

/**
 * A bounded, explicit connection budget under MySQL's default 151 connections,
 * retaining a healthy reserve for single-company multi-branch operation.
 */
export function dbPoolPolicy(): DbPoolPolicy {
  const topology = runtimeWorkerCounts(process.env, "database");
  const auxiliary = topology.split && !process.env.WEB_RUNTIME_ROLE;
  const defaultPool = boundedIntEnv("DB_POOL_LIMIT", 10, 1, 50);
  let connectionLimit = defaultPool;
  let splitBudget: DbPoolPolicy["splitBudget"];
  if (topology.split) {
    for (const key of ["DB_WEB_CONNECTION_BUDGET", "DB_AUX_CONNECTION_BUDGET"]) {
      if (!process.env[key]?.trim()) throw new Error(`Split runtime requires explicit ${key}`);
    }
    const publicLimit = boundedIntEnv("PUBLIC_DB_POOL_LIMIT", defaultPool, 1, 50);
    const adminLimit = boundedIntEnv("ADMIN_DB_POOL_LIMIT", defaultPool, 1, 50);
    const extraWorkers = boundedIntEnv("DB_RUNTIME_EXTRA_WORKERS", 0, 0, 32);
    connectionLimit = auxiliary
      ? defaultPool
      : webRuntimeRole() === "public"
        ? publicLimit
        : adminLimit;
    splitBudget = {
      webConnections:
        topology.publicWorkers * publicLimit +
        topology.adminWorkers * adminLimit +
        extraWorkers * Math.max(publicLimit, adminLimit),
      webLimit: boundedIntEnv("DB_WEB_CONNECTION_BUDGET", 1, 1, 100_000),
      auxiliary: boundedIntEnv("DB_AUX_CONNECTION_BUDGET", 0, 0, 100_000),
    };
  }
  if (auxiliary && splitBudget && connectionLimit > splitBudget.auxiliary) {
    throw new Error("Auxiliary process pool ceiling exceeds declared auxiliary connection budget");
  }
  return {
    connectionLimit,
    webWorkers: topology.total,
    mysqlMaxConnections: boundedIntEnv("MYSQL_MAX_CONNECTIONS", 151, 20, 100_000),
    connectionReserve: boundedIntEnv("DB_CONNECTION_RESERVE", 20, 5, 10_000),
    ...(splitBudget ? { splitBudget } : {}),
  };
}

export function validateDbConnectionBudget(policy = dbPoolPolicy()): {
  projected: number;
  available: number;
} {
  const available = policy.mysqlMaxConnections - policy.connectionReserve;
  if (policy.splitBudget && policy.splitBudget.webConnections > policy.splitBudget.webLimit) {
    throw new Error(
      `Split web connection budget exceeded: ${policy.splitBudget.webConnections} > ${policy.splitBudget.webLimit}`,
    );
  }
  const projected = policy.splitBudget
    ? policy.splitBudget.webConnections + policy.splitBudget.auxiliary
    : policy.connectionLimit * policy.webWorkers;
  if (available < 1 || projected > available) {
    throw new Error(
      `DB connection budget exceeds MySQL capacity: ${projected} projected > ${available} available. ` +
        "Reduce DB_POOL_LIMIT or WEB_INSTANCES; " +
        "or set verified MYSQL_MAX_CONNECTIONS/DB_CONNECTION_RESERVE values.",
    );
  }
  return { projected, available };
}

export function resolveDbStatementTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.DB_STATEMENT_TIMEOUT_MS?.trim();
  if (!raw) {
    return env.NODE_ENV === "production" ? 30_000 : 0;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 600_000) {
    throw new Error("DB_STATEMENT_TIMEOUT_MS must be an integer between 0 and 600000");
  }
  return value;
}

export function resolveDbSslOption(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): mysql.SslOptions | undefined {
  const flag = env.DB_SSL?.trim().toLowerCase();
  const explicitDisable = flag === "0" || flag === "false" || flag === "off";
  if (explicitDisable) return undefined;

  let urlRequestsSsl = false;
  try {
    const parsed = new URL(url);
    const sslParam =
      parsed.searchParams.get("ssl")?.toLowerCase() ??
      parsed.searchParams.get("sslmode")?.toLowerCase();
    urlRequestsSsl = Boolean(
      sslParam && !["0", "false", "disable", "off"].includes(sslParam),
    );
  } catch {
    urlRequestsSsl = false;
  }

  const explicitEnable =
    flag === "1" || flag === "true" || flag === "required" || flag === "on";
  if (!explicitEnable && !urlRequestsSsl) {
    return undefined;
  }

  const rejectUnauthorized =
    env.DB_SSL_REJECT_UNAUTHORIZED?.trim().toLowerCase() !== "false";
  const caPath = env.DB_SSL_CA?.trim();
  const ssl: mysql.SslOptions = { rejectUnauthorized };
  if (caPath) {
    ssl.ca = fs.readFileSync(caPath, "utf8");
  }
  return ssl;
}

export function isLocalOrBridgeDbHost(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").trim().toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

export function supportsMysql2PublicKeyRetrievalOption(
  connectionConfig: unknown = (mysqlCore as { ConnectionConfig?: unknown })
    .ConnectionConfig,
): boolean {
  return (
    typeof (connectionConfig as { parseSecurityFlag?: unknown })
      ?.parseSecurityFlag === "function"
  );
}

export function resolveDbPublicKeyRetrieval(
  url: string,
  ssl: mysql.SslOptions | undefined,
  env: NodeJS.ProcessEnv = process.env,
  supportsOption = supportsMysql2PublicKeyRetrievalOption(),
): boolean | undefined {
  if (!supportsOption) return undefined;
  const flag = env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL?.trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "on") return true;
  if (flag === "0" || flag === "false" || flag === "off") return false;
  if (ssl) return undefined;
  try {
    const parsed = new URL(url);
    const urlFlag = parsed.searchParams
      .get("allowPublicKeyRetrieval")
      ?.trim()
      .toLowerCase();
    if (urlFlag === "true") return true;
    if (urlFlag === "false") return false;
    if (isLocalOrBridgeDbHost(parsed.hostname)) return true;
  } catch {
    return undefined;
  }
  return undefined;
}

export function buildDbPoolOptions(
  url: string,
  connectionLimit: number,
  env: NodeJS.ProcessEnv = process.env,
  supportsPublicKeyRetrieval = supportsMysql2PublicKeyRetrievalOption(),
): mysql.PoolOptions & { allowPublicKeyRetrieval?: boolean } {
  const ssl = resolveDbSslOption(url, env);
  const allowPublicKeyRetrieval = resolveDbPublicKeyRetrieval(
    url,
    ssl,
    env,
    supportsPublicKeyRetrieval,
  );
  return {
    uri: url,
    timezone: "Z",
    connectionLimit,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    connectTimeout: 10_000,
    waitForConnections: true,
    queueLimit: 100,
    ...(ssl ? { ssl } : {}),
    ...(allowPublicKeyRetrieval !== undefined
      ? { allowPublicKeyRetrieval }
      : {}),
  };
}

export function applyConnectionUtcTimezone(conn: unknown): void {
  try {
    const rawConn = conn as {
      query?: (sql: string, cb?: (err: unknown) => void) => unknown;
    };
    if (typeof rawConn?.query !== "function") return;
    // mysql2's `timezone: "Z"` option only controls client-side Date parsing/serialization;
    // it never sets MySQL's session time_zone. Pin every pooled connection to UTC via the
    // callback API (rawConn.query returns a non-Promise mysql2 Query object) so server-side
    // NOW() / CURRENT_TIMESTAMP / DEFAULT (now()) match TZ=UTC Node clocks even when
    // MySQL @@global.time_zone is SYSTEM (e.g. +03:00).
    rawConn.query("SET time_zone = '+00:00'", (err: unknown) => {
      if (err) {
        logger.warn({ err }, "db.set_utc_time_zone_failed");
      }
    });
  } catch (err) {
    logger.warn({ err }, "db.set_utc_time_zone_failed");
  }
}

export function applyConnectionStatementTimeout(
  conn: unknown,
  statementTimeoutMs: number,
): void {
  if (statementTimeoutMs <= 0) return;
  try {
    const rawConn = conn as {
      query?: (sql: string, cb?: (err: unknown) => void) => unknown;
    };
    if (typeof rawConn?.query !== "function") return;
    // mysql2/promise emits callback PoolConnection instances on pool.on("connection");
    // rawConn.query(..., cb) returns a mysql2 Query object (NOT a Promise) whose
    // .then()/.catch() deliberately throws. Handle errors strictly via the callback.
    rawConn.query(
      `SET SESSION max_execution_time = ${statementTimeoutMs}`,
      (err: unknown) => {
        if (err) {
          logger.warn(
            { err, statementTimeoutMs },
            "db.set_statement_timeout_failed",
          );
        }
      },
    );
  } catch (err) {
    logger.warn({ err, statementTimeoutMs }, "db.set_statement_timeout_failed");
  }
}

function createDb(url: string) {
  if (process.env.WEB_RUNTIME_MODE === "split") validateDbConnectionBudget();
  const { connectionLimit } = dbPoolPolicy();
  const statementTimeoutMs = resolveDbStatementTimeoutMs();
  const pool = mysql.createPool(buildDbPoolOptions(url, connectionLimit));
  pool.on("connection", (conn) => {
    applyConnectionUtcTimezone(conn);
    applyConnectionStatementTimeout(conn, statementTimeoutMs);
  });
  return { pool, db: drizzle(pool, { schema, mode: "default" }) };
}

export type DB = ReturnType<typeof createDb>["db"];
/** Transaction handle as passed to `db.transaction(async (tx) => { ... })`. */
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

let _single: ReturnType<typeof createDb> | null = null;
let _closeDbPromise: Promise<void> | null = null;
let _closed = false;

/** إغلاق رشيق لتجمع اتصالات قاعدة البيانات الوحيدة — يُستدعى عند SIGTERM/SIGINT. */
export function closeDb(options?: { permanent?: boolean }): Promise<void> {
  if (options?.permanent) _closed = true;
  if (_closeDbPromise) return _closeDbPromise;
  const closing = (async () => {
    try {
      if (_single) {
        const single = _single;
        await single.pool.end();
        if (_single === single) _single = null;
      }
    } finally {
      _closeDbPromise = null;
    }
  })();
  _closeDbPromise = closing;
  return closing;
}

let _singleBudgetWarned = false;
function warnSingleDbBudgetOnce(): void {
  if (_singleBudgetWarned) return;
  _singleBudgetWarned = true;
  try {
    const policy = dbPoolPolicy();
    const projected = policy.connectionLimit * policy.webWorkers;
    const available = policy.mysqlMaxConnections - policy.connectionReserve;
    if (projected > available) {
      logger.warn(
        {
          projected,
          available,
          connectionLimit: policy.connectionLimit,
          webWorkers: policy.webWorkers,
        },
        "ميزانية اتصالات القاعدة تتجاوز السعة: خفّض DB_POOL_LIMIT أو WEB_INSTANCES، أو ارفع MYSQL_MAX_CONNECTIONS بعد التحقّق من إعداد الخادم",
      );
    }
  } catch {
    // فشل قراءة السياسة (env غير صالح) سيظهر في مساره الأصلي — لا نكسر الإقلاع من هنا.
  }
}

/** Lazily create/return the single-company DB instance from `DATABASE_URL`. */
export function getDb(): DB | null {
  if (_closed) return null;
  if (!_single) {
    const url = process.env.DATABASE_URL;
    if (!url) return null;
    _single = createDb(url);
    warnSingleDbBudgetOnce();
  }
  return _single.db;
}

/** Raw pool for test helpers that need a dedicated connection (e.g. TRUNCATE with FK_CHECKS). */
export function getPool(): mysql.Pool {
  if (!_single) throw new Error("DB pool not initialized — call getDb() first");
  return _single.pool;
}
