import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CloudOff, CloudUpload, RefreshCw } from "lucide-react";
import { connectivity, useConnectivity } from "@/lib/offline/connectivity";
import {
  flushOutbox,
  listOutboxItems,
  readOutboxSummary,
  subscribeOutbox,
  type OutboxSummary,
} from "@/lib/offline/outbox";
import type { OfflineOutboxItem } from "@/lib/offline/db";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { OfflineOutboxPanel } from "./OfflineOutboxPanel";
import {
  buildOfflineReplayInput,
  createOfflineReplayApi,
  type OfflineManagerApproval,
  type OfflineParkedResolutionActions,
  type OfflineReplayRoutes,
} from "./offlineReplayApi";
import { useOfflineAction } from "./useOfflineAction";

/** Shared cashier queue: preserve all replay kinds, identity and online/visibility/30s triggers. */
export function OfflineSyncChip({
  userRole,
  placement = "floating",
  hideWhenIdle = false,
}: {
  userRole?: string | null;
  placement?: "floating" | "inline";
  hideWhenIdle?: boolean;
}) {
  const connState = useConnectivity();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery(undefined, { retry: false });
  const reissueMutation = trpc.offline.reissueOutboxSale.useMutation();
  const dismissMutation = trpc.offline.dismissOutboxItem.useMutation();
  const currentUserId = Number(me.data?.id ?? 0) || null;
  const [summary, setSummary] = useState<OutboxSummary | null>(null);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<OfflineOutboxItem[]>([]);
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const deviceAction = useOfflineAction();
  const {
    run: runSync,
    pending: syncPending,
    error: syncError,
  } = useOfflineAction();
  const {
    run: runRowAction,
    pending: rowPending,
    error: rowError,
  } = useOfflineAction();
  const routes = useMemo<OfflineReplayRoutes>(
    () => ({
      SALE: (input) => utils.client.offline.replaySale.mutate(input),
      PRINT_SALE: (input) => utils.client.offline.replayPrintSale.mutate(input),
      RECEPTION: (input) => utils.client.offline.replayReception.mutate(input),
      RETURN: (input) => utils.client.offline.replayReturn.mutate(input),
    }),
    [utils],
  );
  const directApi = useMemo(() => createOfflineReplayApi(routes), [routes]);
  const approvalApi = useCallback(
    (approval: OfflineManagerApproval) =>
      createOfflineReplayApi(routes, approval),
    [routes],
  );
  const resolutionActions = useMemo<OfflineParkedResolutionActions | undefined>(() => {
    const offlineClient = utils.client?.offline;
    return {
      ...(offlineClient?.lookupPreflightSaleOutcome
        ? {
            probeStatus: async (item) => {
              const res = await offlineClient.lookupPreflightSaleOutcome.query({
                branchId: item.branchId,
                clientRequestId: item.clientRequestId,
                mode: "OBSERVE",
                kind: item.kind ?? "SALE",
                offlineReceiptNumber: item.offlineReceiptNumber,
              });
              return {
                outcome: res.outcome,
                invoiceNumber:
                  "invoiceNumber" in res ? res.invoiceNumber : undefined,
                recoveryStatus:
                  "recoveryStatus" in res ? res.recoveryStatus : undefined,
                discardReason:
                  "discardReason" in res ? res.discardReason : undefined,
              };
            },
          }
        : {}),
      reissueFencedSale: async (args, approval) => {
        const res = await reissueMutation.mutateAsync({
          ...buildOfflineReplayInput(args),
          ...(approval ? { managerApproval: approval } : {}),
        } as never);
        void Promise.resolve(utils.offline?.recoveryQueue?.invalidate?.()).catch(() => {});
        return res;
      },
      dismissParkedItem: async (params) => {
        const res = await dismissMutation.mutateAsync(params);
        void Promise.resolve(utils.offline?.recoveryQueue?.invalidate?.()).catch(() => {});
        return res;
      },
    };
  }, [dismissMutation, reissueMutation, utils]);
  const elevated = Boolean(me.data?.isOwner) || userRole === "admin" || userRole === "manager";
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const refresh = useCallback(() => {
    void readOutboxSummary().then(setSummary);
  }, []);
  const flushNow = useCallback(
    async (force = false) => {
      if (connectivity.get() !== "online" || currentUserId == null) return;
      if (!force) {
        const preSummary = await readOutboxSummary();
        setSummary(preSummary);
        if (preSummary.queued <= 0) return;
      }
      await runSync(async () => {
        let replayedCount = 0;
        const countedApi = createOfflineReplayApi({
          SALE: async (input) => {
            const res = await routes.SALE(input);
            replayedCount += 1;
            return res;
          },
          PRINT_SALE: async (input) => {
            const res = await routes.PRINT_SALE(input);
            replayedCount += 1;
            return res;
          },
          RECEPTION: async (input) => {
            const res = await routes.RECEPTION(input);
            replayedCount += 1;
            return res;
          },
          RETURN: async (input) => {
            const res = await routes.RETURN(input);
            replayedCount += 1;
            return res;
          },
        });
        await flushOutbox(countedApi, { force, currentUserId });
        refresh();
        if (replayedCount > 0) {
          // Cache refresh belongs to its screen; it must not retain the replay lock.
          void Promise.resolve(utils.catalog.posList.invalidate()).catch(
            (error) => notify.err(error),
          );
        }
      });
    },
    [currentUserId, refresh, routes, runSync, utils],
  );
  const runRow = useCallback(
    (id: string, task: () => Promise<void>) =>
      runRowAction(async () => {
        setActiveRowId(id);
        await task();
      }),
    [runRowAction],
  );
  useEffect(() => {
    refresh();
    const offOutbox = subscribeOutbox(() => {
      refresh();
      if (connectivity.get() === "online") {
        void readOutboxSummary().then((s) => {
          if (s.queued > 0 && !s.flushing) void flushNow();
        });
      }
    });
    const offConn = connectivity.subscribe((state) => {
      if (state === "online") void flushNow();
    });
    const onVisible = () => {
      if (document.visibilityState === "visible") void flushNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(() => {
      void readOutboxSummary().then((value) => {
        setSummary(value);
        if (value.queued > 0) void flushNow();
      });
    }, 30_000);
    void flushNow();
    return () => {
      offOutbox();
      offConn();
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(interval);
    };
  }, [flushNow, refresh]);
  useEffect(() => {
    let active = true;
    if (open)
      void listOutboxItems().then((value) => {
        if (active) setItems(value);
      });
    return () => {
      active = false;
    };
  }, [open, summary]);
  if (!summary) return null;
  const busy =
    summary.queued > 0 ||
    summary.parked > 0 ||
    summary.flushing ||
    summary.needsLogin;
  const offline = connState !== "online";
  if (hideWhenIdle && !busy && !offline) return null;
  const chipTone =
    summary.parked > 0 || summary.needsLogin
      ? "bg-[var(--sem-neg)] text-background"
      : summary.flushing
        ? "bg-primary text-primary-foreground"
        : offline
          ? "bg-[var(--sem-warn)] text-background"
          : busy
            ? "bg-primary text-primary-foreground"
            : "border bg-background/90 text-muted-foreground";
  return (
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            placement === "floating"
              ? "fixed bottom-[calc(4.25rem+env(safe-area-inset-bottom,0px))] lg:bottom-3 left-3 z-40 flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-bold shadow-lg"
              : "inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold",
            chipTone,
          )}
        >
          {summary.flushing ? (
            <RefreshCw aria-hidden className="size-3.5 animate-spin" />
          ) : summary.parked > 0 ? (
            <AlertTriangle aria-hidden className="size-3.5" />
          ) : offline ? (
            <CloudOff aria-hidden className="size-3.5" />
          ) : (
            <CloudUpload aria-hidden className="size-3.5" />
          )}
          <span>
            {summary.needsLogin
              ? "سجل الدخول للمزامنة"
              : summary.flushing
                ? "قيد مزامنة المبيعات…"
                : summary.queued > 0
                  ? `${summary.queued} بانتظار المزامنة`
                  : summary.parked > 0
                    ? `${summary.parked} معلقة للمراجعة`
                    : offline
                      ? "دون اتصال"
                      : "متصل"}
          </span>
        </button>
      </PopoverTrigger>
      <OfflineOutboxPanel
        summary={summary}
        items={items}
        currentUserId={currentUserId}
        offline={offline}
        elevated={elevated}
        directApi={directApi}
        syncPending={syncPending}
        syncError={syncError}
        deviceAction={deviceAction}
        rowPending={rowPending}
        rowError={rowError}
        activeRowId={activeRowId}
        runRow={runRow}
        approvalApi={approvalApi}
        resolutionActions={resolutionActions}
        statusNotice={statusNotice}
        onStatusNotice={(msg) => {
          setStatusNotice(msg);
          if (msg) notify.ok(msg);
        }}
        refresh={refresh}
        flushNow={flushNow}
        onClose={() => {
          setStatusNotice(null);
          setOpen(false);
        }}
      />
    </Popover>
  );
}
