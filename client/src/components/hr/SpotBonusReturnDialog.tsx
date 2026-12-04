import { useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type SpotBonusRow = RouterOutputs["hrEnterprise"]["spotBonuses"]["list"][number];

export function SpotBonusReturnDialog({
  bonus,
  employeeId,
  isOwner,
  onClose,
}: {
  bonus: SpotBonusRow;
  employeeId: number;
  isOwner: boolean;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [reason, setReason] = useState("");
  const reqIdRef = useRef<string>(crypto.randomUUID());

  const returnCashMut = trpc.hrEnterprise.spotBonuses.returnCash.useMutation({
    onSuccess: async () => {
      notify.ok("تم استرداد المكافأة الفورية وتوثيق سند القبض والقيد العكسي");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
      onClose();
    },
    onError: (err) => notify.err(err),
  });

  const railValid = isEmployeePaymentRailValid(rail);
  const canSubmit =
    railValid && reason.trim().length >= 3 && !returnCashMut.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 3) {
      notify.err("يرجى إدخال سبب الاسترداد (3 أحرف على الأقل)");
      return;
    }
    if (!railValid) return;

    returnCashMut.mutate({
      id: Number(bonus.id),
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
      shiftId:
        rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
          ? rail.shiftId
          : null,
      referenceNumber:
        rail.paymentMethod !== "CASH"
          ? rail.referenceNumber.trim() || null
          : null,
      cardLastFour:
        rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() || null : null,
      reason: trimmedReason,
      clientRequestId: reqIdRef.current,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              استرداد مكافأة مصروفة #{bonus.id} ({fmt(bonus.amount ?? 0)} د.ع)
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            <EmployeePaymentRailFields
              idPrefix="bonus-ret"
              direction="IN"
              branchId={bonus.branchId}
              amount={String(bonus.amount ?? 0)}
              isOwner={isOwner}
              value={rail}
              onChange={(nextRail) => {
                reqIdRef.current = crypto.randomUUID();
                setRail(nextRail);
              }}
            />

            <div className="space-y-1.5">
              <Label htmlFor="bonus-ret-reason">سبب الاسترداد الموثّق</Label>
              <Textarea
                id="bonus-ret-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder="إرجاع المبلغ لخطأ في الاحتساب أو عدول القرار..."
                required
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {ACTION_LABELS.cancel}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {returnCashMut.isPending
                ? ACTION_LABELS.saving
                : "تأكيد الاسترداد"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
