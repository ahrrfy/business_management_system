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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type LeaveEncashmentRow =
  RouterOutputs["hrEnterprise"]["leaveEncashment"]["list"][number];

export function LeaveEncashmentReturnDialog({
  row,
  branchId,
  isOwner,
  can,
  onClose,
  onCompleted,
}: {
  row: LeaveEncashmentRow;
  branchId?: number | null;
  isOwner: boolean;
  can: (path: string) => boolean;
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}) {
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [reason, setReason] = useState("");
  const reqIdRef = useRef<string>(newClientRequestId());

  const returnCashMut = trpc.leaves.returnEncashmentCash.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم استرداد مبلغ تعويض الإجازات وتوثيق سند القبض واستعادة ${res.restoredDays} يوم إلى رصيد الإجازات`,
      );
      onClose();
      await onCompleted();
    },
    onError: (err) => notify.err(err),
  });

  const railValid = isEmployeePaymentRailValid(rail);
  const trimmedReason = reason.trim();
  const canSubmit =
    isOwner &&
    can("leaves.returnEncashmentCash") &&
    railValid &&
    trimmedReason.length >= 3 &&
    trimmedReason.length <= 240 &&
    !returnCashMut.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (trimmedReason.length < 3) {
      notify.err("يرجى إدخال سبب الاسترداد (3 أحرف على الأقل)");
      return;
    }
    if (!canSubmit) return;

    returnCashMut.mutate({
      id: Number(row.id),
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
      <DialogContent className="sm:max-w-md" dir="rtl">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              استرداد نقد تعويض الإجازات #{row.id}
            </DialogTitle>
            <DialogDescription className="text-right text-xs">
              سيتم توثيق سند قبض عكسي بمبلغ{" "}
              <span dir="ltr" className="font-semibold text-foreground tabular-nums">
                {iqd(row.amount)} د.ع
              </span>{" "}
              وإعادة {row.days} يوم إلى رصيد الإجازات السنوية للموظف.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            <EmployeePaymentRailFields
              idPrefix="leave-enc-ret"
              direction="IN"
              branchId={branchId ?? null}
              amount={String(row.amount ?? 0)}
              isOwner={isOwner}
              value={rail}
              onChange={(nextRail) => {
                reqIdRef.current = newClientRequestId();
                setRail(nextRail);
              }}
            />

            <div className="space-y-1.5">
              <Label htmlFor="leave-enc-ret-reason">سبب الاسترداد الموثق</Label>
              <Textarea
                id="leave-enc-ret-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={240}
                placeholder="إرجاع المبلغ لخطأ في الاحتساب أو عدول عن الصرف المباشر..."
                required
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={returnCashMut.isPending}
              onClick={onClose}
            >
              {ACTION_LABELS.cancel}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {returnCashMut.isPending
                ? ACTION_LABELS.saving
                : "تأكيد استرداد النقد"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
