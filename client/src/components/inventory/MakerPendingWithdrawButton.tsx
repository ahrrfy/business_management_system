import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

interface MakerPendingWithdrawButtonProps {
  kind: "adjustment" | "costRevaluation";
  requestId: number;
}

export function MakerPendingWithdrawButton({
  kind,
  requestId,
}: MakerPendingWithdrawButtonProps) {
  const utils = trpc.useUtils();
  const opKey =
    kind === "adjustment"
      ? "inventory.withdrawAdjustment"
      : "inventory.withdrawCostRevaluation";
  const perm = useOperationPermission(opKey);

  const withdrawAdjustment = trpc.inventory.withdrawAdjustment.useMutation({
    onSuccess: async () => {
      notify.ok("تم سحب طلب تسوية المخزون قبل الاعتماد");
      await utils.inventory.pendingAdjustments.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const withdrawRevaluation = trpc.inventory.withdrawCostRevaluation.useMutation({
    onSuccess: async () => {
      notify.ok("تم سحب طلب اعادة تقييم التكلفة قبل الاعتماد");
      await utils.inventory.costRevaluations.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const isPending =
    withdrawAdjustment.isPending || withdrawRevaluation.isPending;

  const handleWithdraw = async () => {
    if (!perm.allowed) return;
    const ok = await confirm({
      variant: "warning",
      title:
        kind === "adjustment"
          ? "سحب طلب تسوية المخزون"
          : "سحب طلب اعادة تقييم التكلفة",
      description:
        "سيلغى هذا الطلب المعلق الذي انشاته قبل اعتماده دون اي اثر مخزوني او مالي. هل تريد المتابعة؟",
      confirmText: "سحب الطلب",
    });
    if (!ok) return;
    if (kind === "adjustment") {
      withdrawAdjustment.mutate({ id: requestId });
    } else {
      withdrawRevaluation.mutate({ id: requestId });
    }
  };

  return (
    <div className="flex items-center justify-center gap-2">
      <span className="text-xs text-muted-foreground">انت المنشئ (فصل مهام)</span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={isPending || !perm.allowed}
        onClick={() => void handleWithdraw()}
      >
        <Undo2 aria-hidden className="size-3.5 ml-1" />
        سحب الطلب
      </Button>
    </div>
  );
}
