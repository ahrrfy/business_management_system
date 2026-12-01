import type { PayrollPreflightReadiness } from "@shared/hr";
import { canCrossBranches, resolveActorBranchId } from "../../lib/branchAuthority";
import {
  listPendingAdvanceReceiptsForPeriodTx,
  listUnmaterializedLoanRequestsForPeriodTx,
} from "../advances";
import { type Actor, withTx } from "../tx";
import { assertPeriod } from "./helpers";

export async function getPayrollPreflightReadiness(
  period: string,
  actor: Actor,
): Promise<PayrollPreflightReadiness> {
  const p = assertPeriod(period);
  const branchId = canCrossBranches(actor)
    ? null
    : resolveActorBranchId({
        user: {
          ...actor,
          branchId:
            actor.branchId != null && actor.branchId > 0
              ? actor.branchId
              : null,
        },
      });

  return withTx(async (tx) => {
    const pendingLoanRequests = await listUnmaterializedLoanRequestsForPeriodTx(
      tx,
      p,
      { branchId },
    );
    const linkedReceiptIds = new Set(
      pendingLoanRequests
        .map((r) => r.receiptId)
        .filter((rid): rid is number => rid != null),
    );
    const pendingAdvanceReceipts = (
      await listPendingAdvanceReceiptsForPeriodTx(tx, p, { branchId })
    ).filter((r) => !linkedReceiptIds.has(r.receiptId));

    return {
      period: p,
      pendingLoanRequests,
      pendingAdvanceReceipts,
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      hasBlockers:
        pendingLoanRequests.length > 0 || pendingAdvanceReceipts.length > 0,
    };
  });
}
