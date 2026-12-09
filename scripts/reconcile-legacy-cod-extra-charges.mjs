/**
 * Guarded reconciliation CLI for pre-fix legacy COD orders where checkout extra charges
 * were collected in drawer cash (`goodsTender = 0`) leaving `fulfillmentCharges.paidAmount > 0`
 * and `deliveryConsignments.codAmount` understated.
 *
 * Preview / dry-run by default; pass `--apply` to persist changes.
 * Usage:
 *   npx tsx scripts/reconcile-legacy-cod-extra-charges.mjs [--partyId N] [--consignmentId N] [--branchId N] [--actorId N] [--apply] [--json]
 */
import "dotenv/config";
import { closeDb } from "../server/db.ts";
import {
  listLegacyCodChargeCandidates,
  reconcileLegacyCodCharges,
} from "../server/services/delivery/reconcileLegacyExtraCharges.ts";

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const readOption = (flag) => {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return val;
};
const readPositiveInt = (flag) => {
  const raw = readOption(flag);
  if (raw == null) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid ${flag}: ${raw}`);
  return n;
};

const apply = hasFlag("--apply");
const asJson = hasFlag("--json");
const consignmentId = readPositiveInt("--consignmentId");
const partyId = readPositiveInt("--partyId");
const branchId = readPositiveInt("--branchId");
const actorId = readPositiveInt("--actorId") ?? 1;

try {
  const actor = {
    userId: actorId,
    branchId: branchId ?? undefined,
    role: "admin",
  };

  if (consignmentId != null) {
    const result = await reconcileLegacyCodCharges(
      {
        consignmentId,
        dryRun: !apply,
        scopedBranchId: branchId ?? null,
      },
      actor,
    );
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `${apply ? "APPLIED" : "DRY-RUN"} #${result.consignmentId} (${result.consignmentNumber}) inv=${result.invoiceNumber} mode=${result.mode} shift=${result.shiftId}(${result.shiftStatus}) amount=${result.reclassifiedAmount} cod=${result.previousCodAmount}->${result.newCodAmount}`,
      );
    }
  } else {
    const candidates = await listLegacyCodChargeCandidates({
      partyId,
      branchId: branchId ?? null,
    });
    if (!apply) {
      if (asJson) {
        console.log(JSON.stringify({ apply: false, candidates }, null, 2));
      } else {
        console.log(`Found ${candidates.length} legacy COD extra-charge candidate(s):`);
        for (const c of candidates) {
          console.log(
            `  - cn=#${c.consignmentId} (${c.consignmentNumber}) inv=${c.invoiceNumber} party=#${c.partyId} (${c.partyName}) shift=#${c.shiftId}(${c.shiftStatus}) mode=${c.mode} extra=${c.chargeAmount} cod=${c.goodsCodAmount}->${c.projectedCodAmount}`,
          );
        }
      }
    } else {
      const results = [];
      for (const c of candidates) {
        const res = await reconcileLegacyCodCharges(
          {
            consignmentId: c.consignmentId,
            dryRun: false,
            scopedBranchId: branchId ?? null,
          },
          actor,
        );
        results.push(res);
      }
      if (asJson) {
        console.log(JSON.stringify({ apply: true, results }, null, 2));
      } else {
        console.log(`Applied ${results.length} reconciliation(s):`);
        for (const r of results) {
          console.log(
            `  - cn=#${r.consignmentId} (${r.consignmentNumber}) mode=${r.mode} amount=${r.reclassifiedAmount} cod=${r.previousCodAmount}->${r.newCodAmount}`,
          );
        }
      }
    }
  }
} finally {
  await closeDb();
}
