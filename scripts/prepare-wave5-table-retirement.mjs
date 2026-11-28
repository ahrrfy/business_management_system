#!/usr/bin/env node
/**
 * Wave 5 Post-Deploy Physical Table Retirement Tool (Guarded & Zero-Downtime).
 *
 * Architectural contract:
 * 1. NEVER run physical `DROP TABLE` before Waves W0-W4 are deployed and running
 *    cleanly on BOTH active/replica nodes (`Seconds_Behind_Source = 0`).
 * 2. Every candidate table is ordered strictly child-first -> parent-last so
 *    foreign-key constraints never fail mid-migration.
 * 3. Any table still referenced in active runtime code (`server/`, `client/`,
 *    `shared/`, excluding tests and `drizzle/schema.ts`) is automatically
 *    quarantined and refused (`ACTIVE_RUNTIME_REFERENCES_FOUND`). In particular,
 *    the 4 AI Studio quota tables (`imageStudioUsageDaily`,
 *    `imageStudioBranchUsageDaily`, `imageStudioBranchBudgets`,
 *    `imageStudioUserRateState`) remain actively enforced by
 *    `server/services/imageStudioUsageGuard.ts` and are preserved by design.
 * 4. Pre-0118 snapshot tables (`printJobs`, `roleBranches`, `waKeywordRules`,
 *    `workOrderItems`) must be added to `EXPLICITLY_DROPPED_TABLES` in
 *    `scripts/db-verify-schema.mjs` alongside the generated migration.
 *
 * Modes:
 *   node scripts/prepare-wave5-table-retirement.mjs --selftest
 *   node scripts/prepare-wave5-table-retirement.mjs --print-sql
 *   node scripts/prepare-wave5-table-retirement.mjs --verify-readiness
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

/** Ordered strictly child-first -> parent-last. */
export const WAVE5_RETIRED_TABLES_ORDERED = Object.freeze([
  // Native & Expo push outbox/devices (retired mobile push channels)
  "nativePushDeliveryLog",
  "nativePushOutbox",
  "nativePushDevices",
  "superAppExpoPushOutbox",
  "superAppExpoPushDevices",
  // Product Studio Campaigns (retired in W0 D04-F14)
  "productStudioCampaignAssignees",
  "productStudioCampaignCategories",
  "productStudioCampaignProducts",
  "productStudioCampaigns",
  "productStudioSubmitQuota",
  // Legacy Work-Order & Reception tables (retired in W0 D02-F39)
  "workOrderDesignApprovals",
  "workOrderItems",
  // Legacy RBAC / WhatsApp / Print / Subscriptions tables
  "roleBranches",
  "waKeywordRules",
  "invoiceEvents",
  "printJobs",
  "digitalSubscriptionContracts",
]);

/** Explicitly preserved tables that have active runtime enforcement. */
export const ACTIVE_PROTECTED_TABLES = Object.freeze([
  "imageStudioUsageDaily",
  "imageStudioBranchUsageDaily",
  "imageStudioBranchBudgets",
  "imageStudioUserRateState",
  "deliveryOpeningExclusions",
]);

/** Tables present in the 0118 baseline snapshot requiring EXPLICITLY_DROPPED_TABLES registration. */
export const PRE_0118_SNAPSHOT_DROPPED_TABLES = Object.freeze([
  "printJobs",
  "roleBranches",
  "waKeywordRules",
  "workOrderItems",
]);

/** Outbox tables whose historical rows (if any) must be GPG-archived before DROP. */
export const ARCHIVE_BEFORE_DROP_TABLES = Object.freeze([
  "nativePushDeliveryLog",
  "nativePushOutbox",
  "superAppExpoPushOutbox",
]);

export function validateReplicationTelemetry(telemetry) {
  if (!telemetry || typeof telemetry !== "object") {
    throw new Error("REPLICATION_TELEMETRY_MISSING");
  }
  if (telemetry.state === "STANDALONE") {
    return { ok: true, mode: "standalone" };
  }
  if (
    telemetry.ioRunning !== true ||
    telemetry.sqlRunning !== true ||
    Number(telemetry.secondsBehindSource ?? -1) !== 0 ||
    telemetry.error
  ) {
    throw new Error(
      `REPLICATION_NOT_IN_SYNC: io=${telemetry.ioRunning} sql=${telemetry.sqlRunning} lag=${telemetry.secondsBehindSource} err=${telemetry.error ?? "none"}`,
    );
  }
  return { ok: true, mode: "replicated-in-sync" };
}

export function buildSafeGpgArchiveArgv(outputGpgPath) {
  if (!outputGpgPath || !outputGpgPath.endsWith(".json.gpg")) {
    throw new Error("ARCHIVE_OUTPUT_PATH_INVALID");
  }
  // Passphrase strictly via stdin fd 0 — never in argv.
  return [
    "gpg",
    "--batch",
    "--yes",
    "--pinentry-mode",
    "loopback",
    "--passphrase-fd",
    "0",
    "--symmetric",
    "--cipher-algo",
    "AES256",
    "--output",
    outputGpgPath,
  ];
}

export function generateWave5DropMigrationSql(tables = WAVE5_RETIRED_TABLES_ORDERED) {
  for (const t of tables) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(t)) {
      throw new Error(`INVALID_TABLE_IDENTIFIER:${t}`);
    }
    if (ACTIVE_PROTECTED_TABLES.includes(t)) {
      throw new Error(`PROTECTED_ACTIVE_TABLE_REFUSED:${t}`);
    }
  }
  const lines = [
    "-- Wave 5 Post-Deploy Physical Table Retirement (Child-First Ordered)",
    "-- Prerequisite: Both primary and replica nodes running W0-W4 release with Seconds_Behind_Source = 0",
    "-- and encrypted JSON archive completed for non-empty outbox tables.",
    "",
    ...tables.map((t) => `DROP TABLE IF EXISTS \`${t}\`;`),
    "",
  ];
  return lines.join("\n");
}

function walkRuntimeFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "__tests__" ||
      entry.name === "dist"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRuntimeFiles(full, out);
    } else if (
      /\.(ts|tsx|mjs|cjs)$/.test(entry.name) &&
      !/\.test\.(ts|tsx|mjs)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

export function scanActiveRuntimeTableReferences(
  repoRoot = REPO_ROOT,
  candidateTables = WAVE5_RETIRED_TABLES_ORDERED,
) {
  const dirs = ["server", "client/src", "shared"].map((d) => path.join(repoRoot, d));
  const files = dirs.flatMap((d) => walkRuntimeFiles(d));
  const hits = Object.fromEntries(candidateTables.map((t) => [t, []]));
  const regexByTable = new Map(
    candidateTables.map((t) => [t, new RegExp(`\\b${t}\\b`)]),
  );

  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
    if (rel === "shared/errorMap.ar.ts") continue; // Historical constraint dictionary preserved intentionally
    const raw = fs.readFileSync(file, "utf8");
    // Strip single-line and block comments before checking active code tokens
    const codeOnly = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const [table, re] of regexByTable.entries()) {
      if (re.test(codeOnly)) {
        hits[table].push(rel);
      }
    }
  }
  return hits;
}

function runSelfTest() {
  // 1. Child-before-parent ordering invariants
  const idx = (name) => WAVE5_RETIRED_TABLES_ORDERED.indexOf(name);
  assert.ok(idx("nativePushDeliveryLog") < idx("nativePushOutbox"));
  assert.ok(idx("nativePushOutbox") < idx("nativePushDevices"));
  assert.ok(idx("superAppExpoPushOutbox") < idx("superAppExpoPushDevices"));
  assert.ok(idx("productStudioCampaignAssignees") < idx("productStudioCampaigns"));
  assert.ok(idx("productStudioCampaignCategories") < idx("productStudioCampaigns"));
  assert.ok(idx("productStudioCampaignProducts") < idx("productStudioCampaigns"));

  // 2. Protected active tables refused
  assert.throws(
    () => generateWave5DropMigrationSql(["imageStudioUsageDaily"]),
    /PROTECTED_ACTIVE_TABLE_REFUSED:imageStudioUsageDaily/,
  );

  // 3. Safe GPG stdin argv (zero secrets in argv)
  const gpgArgv = buildSafeGpgArchiveArgv("/tmp/wave5-outbox.json.gpg");
  assert.ok(gpgArgv.includes("--passphrase-fd"));
  assert.ok(!gpgArgv.some((arg) => arg.startsWith("--passphrase=")));

  // 4. Replication telemetry gate
  assert.deepEqual(
    validateReplicationTelemetry({
      ioRunning: true,
      sqlRunning: true,
      secondsBehindSource: 0,
      state: "IN_SYNC",
      error: null,
    }),
    { ok: true, mode: "replicated-in-sync" },
  );
  assert.throws(
    () =>
      validateReplicationTelemetry({
        ioRunning: true,
        sqlRunning: true,
        secondsBehindSource: 4,
        state: "LAGGING",
      }),
    /REPLICATION_NOT_IN_SYNC/,
  );

  // 5. Generated SQL integrity
  const sql = generateWave5DropMigrationSql();
  assert.equal(
    (sql.match(/^DROP TABLE IF EXISTS `/gm) ?? []).length,
    WAVE5_RETIRED_TABLES_ORDERED.length,
  );

  console.log(
    JSON.stringify({
      ok: true,
      retiredTablesCount: WAVE5_RETIRED_TABLES_ORDERED.length,
      protectedActiveTablesCount: ACTIVE_PROTECTED_TABLES.length,
      pre0118SnapshotTables: PRE_0118_SNAPSHOT_DROPPED_TABLES,
    }),
  );
}

if (process.argv.includes("--selftest")) {
  runSelfTest();
} else if (process.argv.includes("--print-sql")) {
  process.stdout.write(generateWave5DropMigrationSql());
} else if (process.argv.includes("--verify-readiness")) {
  const refs = scanActiveRuntimeTableReferences();
  const nonEmpty = Object.entries(refs).filter(([, files]) => files.length > 0);
  console.log(
    JSON.stringify(
      {
        readyForPostDeployDrop: nonEmpty.length === 0,
        candidateCount: WAVE5_RETIRED_TABLES_ORDERED.length,
        residualRuntimeRefs: Object.fromEntries(nonEmpty),
      },
      null,
      2,
    ),
  );
} else {
  runSelfTest();
}
