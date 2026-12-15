import { Button } from "@/components/ui/button";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function PurchaseOrderShortCloseButton({
  purchaseOrderId,
  poNumber,
  revisionId,
  expectedVersion,
  onDone,
}: {
  purchaseOrderId: number;
  poNumber: string;
  revisionId: number | null;
  expectedVersion: number;
  onDone?: () => Promise<unknown> | void;
}) {
  const shortCloseMut = trpc.purchases.requestControl.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.status === "APPROVED"
          ? "تم الإغلاق الجزئي لأمر الشراء وتحرير الكميات غير المستلمة"
          : "تم إرسال طلب الإغلاق الجزئي (SHORT_CLOSE) للاعتماد",
      );
      await onDone?.();
    },
    onError: (err) => notify.err(err),
  });

  return (
    <Button
      size="sm"
      variant="outline"
      disabled={shortCloseMut.isPending}
      onClick={async () => {
        const ok = await confirm({
          variant: "warning",
          title: `إغلاق جزئي لأمر الشراء ${poNumber}`,
          description:
            "سيُغلق أمر الشراء عند الكميات المستلمة فعلياً فقط ويُحرّر الفائض غير المستلم لطلب الشراء المرتبط.",
          confirmText: "تأكيد الإغلاق الجزئي",
        });
        if (!ok) return;
        shortCloseMut.mutate({
          purchaseOrderId,
          revisionId,
          expectedVersion,
          kind: "SHORT_CLOSE",
          requestKey: `po-short-close-${purchaseOrderId}-${crypto.randomUUID()}`,
          reason: `إغلاق جزئي بالكمية المستلمة فعلياً لأمر الشراء ${poNumber}`,
        });
      }}
    >
      إغلاق جزئي (SHORT_CLOSE)
    </Button>
  );
}
