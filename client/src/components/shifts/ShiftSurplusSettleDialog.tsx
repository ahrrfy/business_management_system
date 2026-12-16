import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CashVarianceSurplusSettleSection } from "@/components/treasury/CashVarianceSurplusSettleSection";

export function ShiftSurplusSettleDialog({
  target,
  onClose,
  onSettled,
}: {
  target: { id: number; variance: string } | null;
  onClose: () => void;
  onSettled: () => Promise<void>;
}) {
  return (
    <Dialog open={target != null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>تسوية فائض الوردية #{target?.id}</DialogTitle>
        </DialogHeader>
        {target && (
          <CashVarianceSurplusSettleSection
            caseId={target.id}
            sourceKind="SHIFT"
            varianceAmount={target.variance}
            onSettled={onSettled}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
