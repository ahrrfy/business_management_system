import { useRef } from "react";
import { trpc } from "@/lib/trpc";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { fmt } from "@/lib/money";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printShiftOpen } from "@/lib/printing/print";
import { setActiveOfflineCaptureGrant } from "@/lib/offline/outbox";
import { readCrossTabSessionEpoch } from "@/lib/offline/pinLock";

export function usePOSShiftOpening({
  onOpened,
  opening,
  cashierName,
  branchName,
}: {
  onOpened: () => Promise<unknown>;
  opening: string;
  cashierName: string;
  branchName: string;
}) {
  const requestStartedEpochRef = useRef<number>(readCrossTabSessionEpoch());
  const m = trpc.shifts.open.useMutation({
    onSuccess: async (res) => {
      if (res.offlineCaptureGrant) {
        await setActiveOfflineCaptureGrant(res.offlineCaptureGrant, {
          expectedSessionEpoch: requestStartedEpochRef.current,
        });
      }
      try { await onOpened(); } catch { /* noop */ }
      void printShiftOpen({
        shiftId: res.shiftId,
        openingBalance: Number(opening || 0),
        cashierName,
        branchName,
        openedAt: new Date(),
      }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
    },
    onError: (e) => {
      releaseReservedPrintWindow();
      notify.err(e);
    },
  });
  return {
    ...m,
    mutate: ((...args: Parameters<typeof m.mutate>) => {
      requestStartedEpochRef.current = readCrossTabSessionEpoch();
      reservePrintWindow();
      return m.mutate(...args);
    }) as typeof m.mutate,
    mutateAsync: ((...args: Parameters<typeof m.mutateAsync>) => {
      requestStartedEpochRef.current = readCrossTabSessionEpoch();
      reservePrintWindow();
      return m.mutateAsync(...args);
    }) as typeof m.mutateAsync,
  };
}
