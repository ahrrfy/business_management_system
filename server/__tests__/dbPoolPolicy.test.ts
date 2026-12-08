import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyConnectionStatementTimeout,
  buildDbPoolOptions,
  dbPoolPolicy,
  resolveDbPublicKeyRetrieval,
  resolveDbSslOption,
  resolveDbStatementTimeoutMs,
  validateDbConnectionBudget,
} from "../db";

const ENV_KEYS = [
  "WEB_RUNTIME_MODE",
  "WEB_RUNTIME_ROLE",
  "WEB_INSTANCES",
  "PUBLIC_WEB_INSTANCES",
  "ADMIN_WEB_INSTANCES",
  "DB_POOL_LIMIT",
  "PUBLIC_DB_POOL_LIMIT",
  "ADMIN_DB_POOL_LIMIT",
  "DB_WEB_CONNECTION_BUDGET",
  "DB_AUX_CONNECTION_BUDGET",
  "DB_RUNTIME_EXTRA_WORKERS",
  "MYSQL_MAX_CONNECTIONS",
  "DB_CONNECTION_RESERVE",
] as const;

describe("single-company DB pool policy", () => {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
  });

  it("allocates one pool per web worker with full single-company headroom", () => {
    process.env.WEB_INSTANCES = "2";
    process.env.DB_POOL_LIMIT = "10";
    process.env.MYSQL_MAX_CONNECTIONS = "151";
    process.env.DB_CONNECTION_RESERVE = "20";

    const policy = dbPoolPolicy();
    expect(policy).toEqual({
      connectionLimit: 10,
      webWorkers: 2,
      mysqlMaxConnections: 151,
      connectionReserve: 20,
    });
    expect(validateDbConnectionBudget(policy)).toEqual({
      projected: 20,
      available: 131,
    });
  });

  it("enforces split runtime web and auxiliary connection budgets", () => {
    process.env.WEB_RUNTIME_MODE = "split";
    process.env.WEB_RUNTIME_ROLE = "public";
    process.env.PUBLIC_WEB_INSTANCES = "1";
    process.env.ADMIN_WEB_INSTANCES = "2";
    process.env.WEB_INSTANCES = "3";
    process.env.PUBLIC_DB_POOL_LIMIT = "12";
    process.env.ADMIN_DB_POOL_LIMIT = "15";
    process.env.DB_WEB_CONNECTION_BUDGET = "50";
    process.env.DB_AUX_CONNECTION_BUDGET = "20";
    process.env.MYSQL_MAX_CONNECTIONS = "151";
    process.env.DB_CONNECTION_RESERVE = "20";

    const policy = dbPoolPolicy();
    expect(policy.connectionLimit).toBe(12);
    expect(policy.splitBudget).toEqual({
      webConnections: 42,
      webLimit: 50,
      auxiliary: 20,
    });
    expect(validateDbConnectionBudget(policy)).toEqual({
      projected: 62,
      available: 131,
    });
  });

  it("rejects budgets exceeding MySQL capacity", () => {
    process.env.WEB_INSTANCES = "8";
    process.env.DB_POOL_LIMIT = "25";
    process.env.MYSQL_MAX_CONNECTIONS = "151";
    process.env.DB_CONNECTION_RESERVE = "20";
    expect(() => validateDbConnectionBudget()).toThrow(/exceeds MySQL capacity/);
  });

  it("CRYPTO-07: configures optional DB_SSL and production statement timeout cleanly", () => {
    expect(
      resolveDbSslOption("mysql://erp_app:pw@127.0.0.1:3306/erp", {}),
    ).toBeUndefined();
    expect(
      resolveDbSslOption("mysql://erp_app:pw@127.0.0.1:3306/erp", { DB_SSL: "1" }),
    ).toEqual({ rejectUnauthorized: true });
    expect(
      resolveDbSslOption("mysql://erp_app:pw@127.0.0.1:3306/erp?ssl=true", {}),
    ).toEqual({ rejectUnauthorized: true });
    expect(
      resolveDbSslOption("mysql://erp_app:pw@127.0.0.1:3306/erp?ssl=true", {
        DB_SSL: "false",
      }),
    ).toBeUndefined();

    expect(resolveDbStatementTimeoutMs({ NODE_ENV: "production" })).toBe(30_000);
    expect(resolveDbStatementTimeoutMs({ NODE_ENV: "test" })).toBe(0);
    expect(resolveDbStatementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: "15000" })).toBe(15_000);
    expect(() =>
      resolveDbStatementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: "-1" }),
    ).toThrow(/DB_STATEMENT_TIMEOUT_MS/);

    const opts = buildDbPoolOptions("mysql://erp_app:pw@127.0.0.1:3306/erp", 10, {
      DB_SSL: "true",
    });
    expect(opts.ssl).toEqual({ rejectUnauthorized: true });
    expect(opts.connectionLimit).toBe(10);
  });

  it("never invokes .then/.catch on mysql2 callback Query objects inside pool.on('connection')", () => {
    const executedSql: string[] = [];
    const mysql2QueryLike = {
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
      query(sql: string, cb?: (err: unknown) => void) {
        executedSql.push(sql);
        cb?.(null);
        return mysql2QueryLike;
      },
    };
    expect(() => applyConnectionStatementTimeout(fakeCallbackConn, 30_000)).not.toThrow();
    expect(executedSql).toEqual(["SET SESSION max_execution_time = 30000"]);
  });

  it("enables allowPublicKeyRetrieval on mysql2 >= 3.26 only for non-TLS loopback and local Docker bridge hosts", () => {
    expect(
      resolveDbPublicKeyRetrieval("mysql://erp_app:pw@127.0.0.1:3306/erp", undefined, {}, false),
    ).toBeUndefined();
    expect(
      resolveDbPublicKeyRetrieval("mysql://erp_app:pw@127.0.0.1:3306/erp", undefined, {}, true),
    ).toBe(true);
    expect(
      resolveDbPublicKeyRetrieval("mysql://erp_app:pw@172.18.0.1:3307/erp", undefined, {}, true),
    ).toBe(true);
    expect(
      resolveDbPublicKeyRetrieval("mysql://erp_app:pw@db.example.com:3306/erp", undefined, {}, true),
    ).toBeUndefined();
    expect(
      resolveDbPublicKeyRetrieval("mysql://erp_app:pw@192.168.100.50:3306/erp", undefined, {}, true),
    ).toBeUndefined();
    expect(
      resolveDbPublicKeyRetrieval(
        "mysql://erp_app:pw@127.0.0.1:3306/erp",
        { rejectUnauthorized: true },
        {},
        true,
      ),
    ).toBeUndefined();
    expect(
      resolveDbPublicKeyRetrieval(
        "mysql://erp_app:pw@127.0.0.1:3306/erp",
        undefined,
        { DB_ALLOW_PUBLIC_KEY_RETRIEVAL: "false" },
        true,
      ),
    ).toBe(false);

    const legacyPoolOpts = buildDbPoolOptions(
      "mysql://erp_app:pw@127.0.0.1:3306/erp",
      10,
      {},
      false,
    );
    expect(legacyPoolOpts.allowPublicKeyRetrieval).toBeUndefined();

    const modernPoolOpts = buildDbPoolOptions(
      "mysql://erp_app:pw@127.0.0.1:3306/erp",
      10,
      {},
      true,
    );
    expect(modernPoolOpts.allowPublicKeyRetrieval).toBe(true);
  });
});
