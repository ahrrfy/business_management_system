import "dotenv/config";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import Papa from "papaparse";
import { sql } from "drizzle-orm";
import { closeDb, type DB, type Tx } from "../server/db";
import { requireDb, withTx, type Actor } from "../server/services/tx";
import {
  buildHistoricalWorkOrderReviewReport,
  reconcileWorkOrderInvoiceHistoryInTx,
  type AttestHistoricalWorkOrderMaterialsInput,
  type HistoricalAttestationMode,
  type ReconcileWorkOrderInvoiceHistoryReport,
} from "../server/services/workOrder/historicalAttestation";

/**
 * أداة المالك لتسوية وردم سجلّ فواتير أوامر الشغل التاريخية وتوثيق المواد:
 *   - `--review`: قراءة تشخيصية خالصة (تُصنّف الشرائح وتُخرج طابور المراجعة بلا أي تعديل).
 *   - `--dry-run`: تنفّذ كامل الردم والتوثيق داخل معاملة واحدة ثم ترمي `DryRunComplete` لإجبار ROLLBACK كامل.
 *   - `--apply`: تتطلّب `CONFIRM_APPLY=RECONCILE_WORKORDER_INVOICE_HISTORY_2026` + `--actor-user-id=<id>`
 *                وتحقّق بصمة قاعدة البيانات (`DB_TARGET_EXPECTED_UUID` + `EXPECTED_DATABASE_NAME`).
 *   - `--attest-csv=<path>`: ملف CSV اختياري لتوثيق المواد التاريخية (أعمدة:
 *     `workOrderId,mode,variantId,baseQuantity,unitCostOverride,reason`).
 */

const CONFIRM_TOKEN = "RECONCILE_WORKORDER_INVOICE_HISTORY_2026";

class DryRunComplete extends Error {
  constructor(readonly report: ReconcileWorkOrderInvoiceHistoryReport) {
    super("Work-order invoice history dry-run rolled back cleanly");
  }
}

function parseCliArgs(argv: readonly string[]) {
  let mode: "--review" | "--dry-run" | "--apply" = "--review";
  const seenModes: string[] = [];
  let actorUserId: number | null = null;
  let attestCsvPath: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--review" || arg === "--dry-run" || arg === "--apply") {
      seenModes.push(arg);
      mode = arg;
    } else if (arg.startsWith("--actor-user-id=")) {
      actorUserId = Number(arg.slice("--actor-user-id=".length));
    } else if (arg === "--actor-user-id") {
      actorUserId = Number(argv[++i]);
    } else if (arg.startsWith("--attest-csv=")) {
      attestCsvPath = arg.slice("--attest-csv=".length).trim();
    } else if (arg === "--attest-csv") {
      attestCsvPath = (argv[++i] ?? "").trim();
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (seenModes.length > 1) {
    throw new Error("Choose exactly one mode: --review, --dry-run, or --apply");
  }

  return { mode, actorUserId, attestCsvPath };
}

function requiredEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function firstRow(response: unknown): Record<string, unknown> | null {
  const row =
    Array.isArray(response) && Array.isArray(response[0])
      ? response[0][0]
      : null;
  return row != null && typeof row === "object" && !Array.isArray(row)
    ? (row as Record<string, unknown>)
    : null;
}

async function assertTargetIdentity(executor: DB | Tx): Promise<void> {
  const expectedUuid = process.env.DB_TARGET_EXPECTED_UUID?.trim();
  const expectedDb = process.env.EXPECTED_DATABASE_NAME?.trim();
  const response: unknown = await executor.execute(
    sql`SELECT @@server_uuid AS serverUuid, DATABASE() AS databaseName`,
  );
  const row = firstRow(response);
  if (!row) throw new Error("Unable to read database identity");
  if (expectedUuid && row.serverUuid !== expectedUuid) {
    throw new Error(
      `Database server_uuid mismatch: expected ${expectedUuid}, got ${String(row.serverUuid)}`,
    );
  }
  if (expectedDb && row.databaseName !== expectedDb) {
    throw new Error(
      `Database name mismatch: expected ${expectedDb}, got ${String(row.databaseName)}`,
    );
  }
}

export function parseAttestationsCsv(
  csvContent: string,
): AttestHistoricalWorkOrderMaterialsInput[] {
  const parsed = Papa.parse<Record<string, string>>(csvContent, {
    header: true,
    skipEmptyLines: true,
  });
  if (parsed.errors.length > 0) {
    throw new Error(`CSV parse error: ${parsed.errors[0]!.message}`);
  }

  const validModes = new Set<HistoricalAttestationMode>([
    "STOCK_AND_COST",
    "COST_ONLY",
    "CONFIRM_PURE_SERVICE_ZERO_COST",
  ]);
  const grouped = new Map<number, AttestHistoricalWorkOrderMaterialsInput>();

  for (let idx = 0; idx < parsed.data.length; idx += 1) {
    const raw = parsed.data[idx]!;
    const workOrderId = Number(raw.workOrderId?.trim());
    const mode = (raw.mode?.trim() || "COST_ONLY") as HistoricalAttestationMode;
    const reason =
      raw.reason?.trim() || "توثيق مواد تاريخية معتمد من المالك عبر ملف CSV";

    if (!Number.isSafeInteger(workOrderId) || workOrderId <= 0) {
      throw new Error(`Row ${idx + 2}: invalid workOrderId`);
    }
    if (!validModes.has(mode)) {
      throw new Error(`Row ${idx + 2}: invalid mode "${String(raw.mode)}"`);
    }

    const existing = grouped.get(workOrderId);
    if (existing && existing.mode !== mode) {
      throw new Error(
        `Row ${idx + 2}: conflicting attestation modes for workOrderId ${workOrderId}`,
      );
    }

    const entry: AttestHistoricalWorkOrderMaterialsInput = existing ?? {
      workOrderId,
      mode,
      materials: [],
      reason,
      clientRequestId: `cli-reconcile-wo-${workOrderId}-${mode}`,
    };

    if (mode !== "CONFIRM_PURE_SERVICE_ZERO_COST") {
      const variantId = Number(raw.variantId?.trim());
      const baseQuantity = raw.baseQuantity?.trim() ?? "";
      if (!Number.isSafeInteger(variantId) || variantId <= 0 || !baseQuantity) {
        throw new Error(
          `Row ${idx + 2}: variantId and baseQuantity are required for mode ${mode}`,
        );
      }
      entry.materials.push({
        variantId,
        baseQuantity,
        unitCostOverride: raw.unitCostOverride?.trim() || null,
      });
    }

    grouped.set(workOrderId, entry);
  }

  return Array.from(grouped.values());
}

async function main(): Promise<void> {
  const { mode, actorUserId, attestCsvPath } = parseCliArgs(
    process.argv.slice(2),
  );
  const databaseUrl = new URL(requiredEnv("DATABASE_URL"));
  if (databaseUrl.protocol !== "mysql:") {
    throw new Error("Unsupported DATABASE_URL protocol (expected mysql:)");
  }

  const attestations = attestCsvPath
    ? parseAttestationsCsv(await readFile(attestCsvPath, "utf8"))
    : [];

  const db = requireDb();
  await assertTargetIdentity(db);

  if (mode === "--review") {
    const review = await buildHistoricalWorkOrderReviewReport(db);
    console.log(
      JSON.stringify(
        {
          mode: "REVIEW_READ_ONLY",
          ...review,
          pendingCsvAttestations: attestations.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  const resolvedActorId =
    actorUserId ?? Number(process.env.ACTOR_USER_ID?.trim() || "0");
  if (!Number.isSafeInteger(resolvedActorId) || resolvedActorId <= 0) {
    throw new Error(
      "Provide --actor-user-id=<id> (or ACTOR_USER_ID env) for --dry-run / --apply",
    );
  }

  if (mode === "--apply") {
    requiredEnv("DB_TARGET_EXPECTED_UUID");
    requiredEnv("EXPECTED_DATABASE_NAME");
    if (requiredEnv("CONFIRM_APPLY") !== CONFIRM_TOKEN) {
      throw new Error(
        `CONFIRM_APPLY must equal "${CONFIRM_TOKEN}" to commit historical reconciliation`,
      );
    }
    const expectedSha = process.env.EXPECTED_RELEASE_SHA?.trim();
    if (expectedSha) {
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      if (headSha !== expectedSha) {
        throw new Error(
          `HEAD (${headSha}) does not match EXPECTED_RELEASE_SHA (${expectedSha})`,
        );
      }
    }
  }

  const resolvedBranchId = Number(process.env.ACTOR_BRANCH_ID?.trim() || "1");
  const actor: Actor & { role: string; isOwner: boolean } = {
    userId: resolvedActorId,
    branchId: Number.isSafeInteger(resolvedBranchId) && resolvedBranchId > 0 ? resolvedBranchId : 1,
    role: "admin",
    isOwner: true,
  };

  try {
    const report = await withTx(async (tx) => {
      await assertTargetIdentity(tx);
      const res = await reconcileWorkOrderInvoiceHistoryInTx(tx, actor, {
        attestations,
      });
      if (mode === "--dry-run") {
        throw new DryRunComplete(res);
      }
      return res;
    });
    console.log(
      JSON.stringify({ mode: "APPLIED", ...report }, null, 2),
    );
  } catch (err) {
    if (err instanceof DryRunComplete) {
      console.log(
        JSON.stringify(
          { mode: "DRY_RUN_ROLLED_BACK", ...err.report },
          null,
          2,
        ),
      );
      return;
    }
    throw err;
  }
}

const isMainModule =
  process.argv[1] != null &&
  process.argv[1].endsWith("reconcile-workorder-invoice-history.ts");

if (isMainModule) {
  main()
    .catch((err: unknown) => {
      console.error(
        err instanceof Error ? err.message : "Historical reconciliation failed",
      );
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
