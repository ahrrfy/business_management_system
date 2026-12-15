import { Button } from "@/components/ui/button";
import { confirm } from "@/lib/confirm";
import { newClientRequestId } from "@/lib/countQueue";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function CancelPendingCashDropButton({
  inReceiptId,
  referenceNumber,
  onCancelled,
}: {
  inReceiptId: number;
  referenceNumber: string;
  onCancelled?: () => void;
}) {
  const utils = trpc.useUtils();
  const cancelMut = trpc.shifts.cancelPendingCashDrop.useMutation({
    onSuccess: (res) => {
      notify.ok(
        res.idempotent
          ? "السحب النقدي ملغى مسبقاً"
          : "تم إلغاء السحب النقدي وإرجاعه لدرج الوردية",
        `السند ${res.dropNumber} — ${fmtAr(res.amount)} د.ع`,
      );
      void utils.treasury.pendingHandoverReceipts.invalidate();
      void utils.treasury.getDashboard.invalidate();
      void utils.treasury.getRecentMovements.invalidate();
      void utils.shifts.invalidate();
      onCancelled?.();
    },
    onError: (err) => notify.err(err),
  });

  return (
    <Button
      size="sm"
      variant="outline"
      disabled={cancelMut.isPending}
      onClick={async () => {
        const ok = await confirm({
          variant: "danger",
          title: `إلغاء السحب النقدي المعلّق ${referenceNumber}`,
          description:
            "سيُعاد المبلغ ذرياً إلى درج الوردية المفتوحة ويُلغى سند الاستلام المعلّق (قبل العدّ أو القبول فقط).",
          confirmText: "تأكيد الإلغاء وإرجاع النقد للدرج",
        });
        if (!ok) return;
        cancelMut.mutate({
          inReceiptId,
          reason: `إلغاء سحب نقدي خاطئ قبل القبول (${referenceNumber})`,
          clientRequestId: newClientRequestId(),
        });
      }}
    >
      إلغاء سحب معلّق
    </Button>
  );
}
