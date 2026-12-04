import {
  derivePrintAuditOutcome,
  printFailureCodeFromError,
} from "@shared/printAudit";
import { printVoucherWithAudit, type VoucherDetailRecord } from "@/components/vouchers/voucherExport";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function useSafeHrVoucherPrinter(
  can: (op: string) => boolean,
  branchMap?: Map<number, string>,
) {
  const utils = typeof trpc.useUtils === "function" ? trpc.useUtils() : null;
  const meQ = trpc.auth?.me?.useQuery ? trpc.auth.me.useQuery() : null;
  const reqTreasury = trpc.printAudit?.requestTreasury?.useMutation
    ? trpc.printAudit.requestTreasury.useMutation()
    : null;
  const outTreasury = trpc.printAudit?.outcomeTreasury?.useMutation
    ? trpc.printAudit.outcomeTreasury.useMutation()
    : null;

  return async (
    receiptId: number | null | undefined,
    voucher?: VoucherDetailRecord | null,
    mode: "thermal" | "a4" = "a4",
  ): Promise<void> => {
    const rid = receiptId != null ? Number(receiptId) : 0;
    if (!Number.isInteger(rid) || rid <= 0) return;
    const actorName = meQ?.data?.name ?? "";
    await printVoucherWithAudit({
      receiptId: rid,
      mode,
      fetchVoucher: async (id) =>
        voucher ??
        (can("vouchers.get") && utils?.vouchers?.get?.fetch
          ? await utils.vouchers.get.fetch({ receiptId: id })
          : null),
      branchMap,
      runPrintAudit:
        can("printAudit.requestTreasury") && reqTreasury && outTreasury
          ? async (inp) => {
              const requestId = crypto.randomUUID();
              const audit = await reqTreasury.mutateAsync({
                requestId,
                documentType: inp.documentType,
                documentId: inp.documentId,
                branchId: inp.branchId ?? null,
                channel: inp.channel,
                copies: 1,
              });
              try {
                const res = await inp.open({ ...audit, requestId });
                const completion = derivePrintAuditOutcome(inp.channel, res);
                await outTreasury.mutateAsync({ requestId, ...completion });
                return res;
              } catch (err) {
                await outTreasury
                  .mutateAsync({
                    requestId,
                    outcome: "FAILED",
                    failureCode: printFailureCodeFromError(err),
                  })
                  .catch(() => undefined);
                throw err;
              }
            }
          : (inp) =>
              Promise.resolve(
                inp.open({
                  requestId: crypto.randomUUID(),
                  actorName,
                  requestedAt: new Date().toISOString(),
                  reprint: false,
                }),
              ),
      onError: (err) => notify.err(err),
    });
  };
}
