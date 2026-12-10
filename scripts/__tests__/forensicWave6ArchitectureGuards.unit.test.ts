import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

interface SchemaColumnRow {
  tableName: string;
  columnName: string;
  columnType?: string;
}

interface SchemaIndexRow {
  tableName: string;
  indexName: string;
}

interface SchemaCheckRow {
  tableName: string;
  constraintName: string;
  checkClause?: string;
}

interface ZakatAndFulfillmentContractInput {
  columnRows: SchemaColumnRow[];
  indexRows: SchemaIndexRow[];
  checkRows: SchemaCheckRow[];
}

interface DbVerifySchemaModule {
  ZAKAT_AND_FULFILLMENT_REQUIRED_COLUMNS: Readonly<
    Record<string, readonly string[]>
  >;
  ZAKAT_AND_FULFILLMENT_REQUIRED_INDEXES: ReadonlyArray<
    readonly [string, string]
  >;
  ZAKAT_AND_FULFILLMENT_REQUIRED_CHECKS: ReadonlyArray<
    readonly [string, string]
  >;
  buildValidZakatAndFulfillmentContractInput(): ZakatAndFulfillmentContractInput;
  collectZakatAndFulfillmentSchemaContractErrors(
    input?: Partial<ZakatAndFulfillmentContractInput>,
  ): string[];
  runOperationalContractSelftest(opts?: { quiet?: boolean }): void;
}

interface RouterTxViolationHit {
  helper: "withTx" | "requireDb";
  callee: string;
  line: number;
}

interface RouterTxBoundaryEvalResult {
  ok: boolean;
  invalidBaselineKeys: string[];
  violations: Array<{
    rel: string;
    count: number;
    allowed: number;
    hits: RouterTxViolationHit[];
  }>;
  sortedEntries: Array<[string, number]>;
}

interface RouterTxBoundaryModule {
  FORBIDDEN_ROUTER_TX_HELPERS: readonly ["withTx", "requireDb"];
  detectRouterTxBoundaryViolations(
    source: string,
    fileName?: string,
  ): RouterTxViolationHit[];
  evaluateRouterTxBoundaryBaseline(params: {
    actualCounts: Record<string, number> | Map<string, number>;
    detailByFile?: Map<string, RouterTxViolationHit[]>;
    baseline: Record<string, number>;
  }): RouterTxBoundaryEvalResult;
  runSelfTest(opts?: { quiet?: boolean }): void;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DB_VERIFY_MODULE_URL = pathToFileURL(
  path.resolve(REPO_ROOT, "scripts/db-verify-schema.mjs"),
).href;
const ROUTER_TX_GUARD_PATH = path.resolve(
  REPO_ROOT,
  "scripts/check-router-tx-boundary.mjs",
);
const ROUTER_TX_MODULE_URL = pathToFileURL(ROUTER_TX_GUARD_PATH).href;
const ROUTER_TX_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "scripts/router-tx-boundary-baseline.json",
);
const VERIFIED_ORPHANS_PATH = path.resolve(
  REPO_ROOT,
  "scripts/__tests__/verifiedOrphanUnitTests.json",
);
const TYPECHECK_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "scripts/test-typecheck-baseline.json",
);

let dbVerifyMod: DbVerifySchemaModule;
let routerTxMod: RouterTxBoundaryModule;

beforeAll(async () => {
  dbVerifyMod = (await import(DB_VERIFY_MODULE_URL)) as DbVerifySchemaModule;
  routerTxMod = (await import(ROUTER_TX_MODULE_URL)) as RouterTxBoundaryModule;
});

describe("W-04(b): db-verify-schema pure Zakat/Sadaqah & Fulfillment contracts", () => {
  it("accepts a complete valid production schema without requiring retired workOrderDesignApprovals", () => {
    const valid = dbVerifyMod.buildValidZakatAndFulfillmentContractInput();
    expect(
      Object.keys(dbVerifyMod.ZAKAT_AND_FULFILLMENT_REQUIRED_COLUMNS),
    ).toEqual(
      expect.arrayContaining([
        "sadaqahRules",
        "sadaqahMonthlyRuns",
        "sadaqahInvoiceAllocations",
        "sadaqahCarryovers",
        "charityBeneficiaries",
        "zakatAssessments",
        "charityDisbursements",
        "fulfillmentCharges",
        "fulfillmentChargePayments",
        "workOrderDesignRevisions",
      ]),
    );
    expect(
      Object.keys(dbVerifyMod.ZAKAT_AND_FULFILLMENT_REQUIRED_COLUMNS),
    ).not.toContain("workOrderDesignApprovals");
    expect(
      dbVerifyMod.ZAKAT_AND_FULFILLMENT_REQUIRED_CHECKS.map(([, c]) => c),
    ).not.toContain("chk_wo_design_approval_maker_checker");

    expect(
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors(valid),
    ).toEqual([]);
  });

  it("rejects missing Zakat or Sadaqah tables and columns", () => {
    const valid = dbVerifyMod.buildValidZakatAndFulfillmentContractInput();

    const missingZakatTable =
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors({
        ...valid,
        columnRows: valid.columnRows.filter(
          (row) => row.tableName !== "zakatAssessments",
        ),
      });
    expect(
      missingZakatTable.some((err) => err.includes("zakatAssessments")),
    ).toBe(true);

    const missingSadaqahColumn =
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors({
        ...valid,
        columnRows: valid.columnRows.filter(
          (row) =>
            !(
              row.tableName === "sadaqahMonthlyRuns" &&
              row.columnName === "netPayable"
            ),
        ),
      });
    expect(
      missingSadaqahColumn.some((err) =>
        err.includes("sadaqahMonthlyRuns.netPayable"),
      ),
    ).toBe(true);
  });

  it("rejects missing fulfillmentCharges/fulfillmentChargePayments columns, indexes, enums, and stale 0444 CHECK", () => {
    const valid = dbVerifyMod.buildValidZakatAndFulfillmentContractInput();

    const missingInvoiceCol =
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors({
        ...valid,
        columnRows: valid.columnRows.filter(
          (row) =>
            !(
              row.tableName === "fulfillmentCharges" &&
              row.columnName === "invoiceId"
            ),
        ),
      });
    expect(
      missingInvoiceCol.some((err) =>
        err.includes("fulfillmentCharges.invoiceId"),
      ),
    ).toBe(true);

    const staleStatusEnum =
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors({
        ...valid,
        columnRows: valid.columnRows.map((row) =>
          row.tableName === "fulfillmentCharges" && row.columnName === "status"
            ? { ...row, columnType: "enum('DRAFT','APPROVED','CANCELLED')" }
            : row,
        ),
      });
    expect(
      staleStatusEnum.some(
        (err) =>
          err.includes("fulfillmentCharges.status") &&
          err.includes("COMPLETED"),
      ),
    ).toBe(true);

    const missingIndexAndStaleCheck =
      dbVerifyMod.collectZakatAndFulfillmentSchemaContractErrors({
        ...valid,
        indexRows: valid.indexRows.filter(
          (row) => row.indexName !== "uq_fcp_allocation",
        ),
        checkRows: valid.checkRows.map((row) =>
          row.constraintName === "chk_fc_customer"
            ? {
                ...row,
                checkClause:
                  "((`amount` = 0) or (`customerId` is not null))",
              }
            : row,
        ),
      });
    expect(
      missingIndexAndStaleCheck.some((err) =>
        err.includes("fulfillmentChargePayments.uq_fcp_allocation"),
      ),
    ).toBe(true);
    expect(
      missingIndexAndStaleCheck.some((err) => err.includes("0444")),
    ).toBe(true);
  });

  it("runs operational contract selftest purely without any MySQL connection", () => {
    expect(() =>
      dbVerifyMod.runOperationalContractSelftest({ quiet: true }),
    ).not.toThrow();
  });
});

describe("Wave 6 router transaction boundary guard (check-router-tx-boundary)", () => {
  it("passes its internal selftest both in-process and via --selftest CLI", () => {
    expect(() => routerTxMod.runSelfTest({ quiet: true })).not.toThrow();

    const cli = spawnSync(process.execPath, [ROUTER_TX_GUARD_PATH, "--selftest"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("check-router-tx-boundary");
  });

  it("accepts a clean service-delegating router and ignores comments/strings/type expressions", () => {
    const cleanSource = `
      import type { Actor } from "../services/tx";
      import { settleReturnOrder } from "../services/returnService";
      // withTx(async (tx) => tx)
      /* requireDb() */
      type DbClient = ReturnType<typeof import("../services/tx").requireDb>;
      const msg = "Never call withTx( or requireDb( in routers";
      export async function handleReturn(input: unknown, actor: Actor) {
        return settleReturnOrder(input, actor, msg.length);
      }
    `;
    expect(routerTxMod.detectRouterTxBoundaryViolations(cleanSource)).toEqual(
      [],
    );
  });

  it("rejects direct, aliased, and namespace calls to withTx or requireDb in new or existing routers", () => {
    const leakySource = `
      import { withTx, requireDb as getLiveDb } from "../services/tx";
      import * as txMod from "../services/tx";
      export async function leakyEndpoint() {
        const db = getLiveDb();
        await txMod["withTx"](async () => db);
        return withTx(async (tx) => tx);
      }
    `;
    const hits = routerTxMod.detectRouterTxBoundaryViolations(
      leakySource,
      "server/routers/newFeatureRouter.ts",
    );
    expect(hits.map((h) => h.helper)).toEqual([
      "requireDb",
      "withTx",
      "withTx",
    ]);

    const cleanRouterLeak = routerTxMod.evaluateRouterTxBoundaryBaseline({
      actualCounts: {
        "server/routers/newFeatureRouter.ts": hits.length,
        "server/routers/accountsRouter.ts": 1,
      },
      baseline: {
        "server/routers/accountsRouter.ts": 1,
      },
    });
    expect(cleanRouterLeak.ok).toBe(false);
    expect(cleanRouterLeak.violations.map((v) => v.rel)).toEqual([
      "server/routers/newFeatureRouter.ts",
    ]);

    const legacySpike = routerTxMod.evaluateRouterTxBoundaryBaseline({
      actualCounts: {
        "server/routers/accountsRouter.ts": 2,
      },
      baseline: {
        "server/routers/accountsRouter.ts": 1,
      },
    });
    expect(legacySpike.ok).toBe(false);
    expect(legacySpike.violations[0]?.allowed).toBe(1);
    expect(legacySpike.violations[0]?.count).toBe(2);
  });

  it("validates router-tx-boundary-baseline.json structure", () => {
    expect(fs.existsSync(ROUTER_TX_BASELINE_PATH)).toBe(true);
    const baseline = JSON.parse(
      fs.readFileSync(ROUTER_TX_BASELINE_PATH, "utf8"),
    ) as Record<string, number>;
    const evalRes = routerTxMod.evaluateRouterTxBoundaryBaseline({
      actualCounts: {},
      baseline,
    });
    expect(evalRes.invalidBaselineKeys).toEqual([]);
  });
});

describe("W-04(a): verifiedOrphanUnitTests.json manifest integrity", () => {
  it("lists existing, sorted, deduplicated, type-clean pure unit test paths", () => {
    expect(fs.existsSync(VERIFIED_ORPHANS_PATH)).toBe(true);
    const raw = JSON.parse(
      fs.readFileSync(VERIFIED_ORPHANS_PATH, "utf8"),
    ) as unknown;
    expect(Array.isArray(raw)).toBe(true);
    const orphanPaths = raw as string[];
    expect(orphanPaths.length).toBeGreaterThan(0);

    const sortedUnique = Array.from(new Set(orphanPaths)).sort((a, b) =>
      a.localeCompare(b),
    );
    expect(orphanPaths).toEqual(sortedUnique);

    const typeBaseline = JSON.parse(
      fs.readFileSync(TYPECHECK_BASELINE_PATH, "utf8"),
    ) as Record<string, number>;

    for (const relPath of orphanPaths) {
      expect(relPath).toMatch(/^(client|shared|scripts|server)\/.+\.test\.tsx?$/);
      const absPath = path.resolve(REPO_ROOT, relPath);
      expect(fs.existsSync(absPath), `Missing orphan test file: ${relPath}`).toBe(
        true,
      );
      expect(fs.statSync(absPath).isFile()).toBe(true);
      expect(
        typeBaseline[relPath] ?? 0,
        `Orphan test ${relPath} must have 0 errors in tsconfig.test.json`,
      ).toBe(0);
    }
  });
});
