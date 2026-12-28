import { Clock, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { confirm } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { workOrderControlTypeLabel } from "./WorkOrderControlApprovals";

export function WorkOrderPendingControlsBanner({
  workOrderId,
  enabled = true,
  onWithdrawn,
}: {
  workOrderId: number;
  enabled?: boolean;
  onWithdrawn?: () => void;
}) {
  const utils = trpc.useUtils();
  const pendingQ = trpc.workOrders.orderPendingControls.useQuery(
    { workOrderId },
    { enabled: enabled && Number.isFinite(workOrderId) && workOrderId > 0 },
  );
  const withdrawMut = trpc.workOrders.withdrawControl.useMutation({
    onSuccess: async (res) => {
      notify.ok(res.replayed ? "الطلب مسحوب سابقاً" : "تم سحب طلب التحكم وإلغاء تعليقه");
      await Promise.all([
        utils.workOrders.orderPendingControls.invalidate({ workOrderId }),
        utils.workOrders.pendingControlRequests.invalidate(),
        utils.workOrders.controlPreflight.invalidate({ workOrderId }),
      ]);
      onWithdrawn?.();
    },
    onError: (err) => notify.err(err),
  });

  const rows = pendingQ.data ?? [];
  if (rows.length === 0) return null;

  async function handleWithdraw(requestId: number, requestType: string) {
    const ok = await confirm({
      variant: "warning",
      title: `سحب طلب التحكم #${requestId}`,
      description: `سيتم سحب طلب «${workOrderControlTypeLabel(requestType)}» قبل مراجعته دون أي أثر مالي أو مخزني.`,
      confirmText: "سحب الطلب",
      cancelText: "تراجع",
    });
    if (!ok) return;
    withdrawMut.mutate({ id: requestId, reason: "سحبه الطالب من صفحة أمر الشغل" });
  }

  return (
    <div className="space-y-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/35 p-3">
      <div className="flex items-center gap-2 text-xs font-bold text-[var(--sem-warn)]">
        <Clock aria-hidden className="size-4 shrink-0" />
        <span>طلبات تحكم معلقة على أمر الشغل ({rows.length})</span>
      </div>
      <div className="space-y-1.5">
        {rows.map((row) => (
          <div
            key={row.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background px-3 py-2 text-xs"
          >
            <div className="space-y-0.5">
              <div className="font-semibold text-foreground">
                {workOrderControlTypeLabel(row.requestType)} · طلب #{row.id}
                {row.isOutdated ? " (متقادم النسخة)" : ""}
              </div>
              <div className="text-muted-foreground">
                السبب: {row.reason} · الطالب: {row.requestedByName} · {fmtDateTime(row.createdAt)}
              </div>
            </div>
            {row.canWithdraw && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={withdrawMut.isPending}
                onClick={() => void handleWithdraw(Number(row.id), row.requestType)}
              >
                <Undo2 aria-hidden className="me-1 size-3.5" />
                سحب الطلب
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
