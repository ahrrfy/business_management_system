import { useState } from "react";
import { RotateCcw, Trash2 } from "lucide-react";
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
import { ACTION_LABELS } from "@shared/actionLabels";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function PurchaseOrderWithdrawButton({
  purchaseOrderId,
  poNumber,
  status,
  expectedVersion,
  canWithdraw,
  onDone,
}: {
  purchaseOrderId: number;
  poNumber: string;
  status: string;
  expectedVersion: number;
  canWithdraw: boolean;
  onDone?: () => Promise<unknown> | void;
}) {
  const [action, setAction] = useState<"RETURN_TO_DRAFT" | "CANCEL" | null>(
    null,
  );
  const [reason, setReason] = useState("");
  const [requestKey, setRequestKey] = useState(
    () => `po-withdraw-${purchaseOrderId}-${crypto.randomUUID()}`,
  );

  const withdrawMut = trpc.purchases.withdrawOrder.useMutation({
    onSuccess: async (res) => {
      const doneAction = action;
      setAction(null);
      setReason("");
      setRequestKey(`po-withdraw-${purchaseOrderId}-${crypto.randomUUID()}`);
      notify.ok(
        doneAction === "RETURN_TO_DRAFT" || res.orderStatus === "DRAFT"
          ? `تم سحب الامر ${poNumber} واعادته الى المسودة للتعديل`
          : `تم سحب والغاء الامر ${poNumber} قبل الاستلام`,
      );
      await onDone?.();
    },
    onError: (err) => notify.err(err),
  });

  if (!canWithdraw || (status !== "DRAFT" && status !== "SENT")) {
    return null;
  }

  return (
    <>
      {status === "SENT" ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setReason("");
            setAction("RETURN_TO_DRAFT");
          }}
        >
          <RotateCcw aria-hidden className="size-4" />
          سحب للمسودة
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="destructive"
        onClick={() => {
          setReason("");
          setAction("CANCEL");
        }}
      >
        <Trash2 aria-hidden className="size-4" />
        {status === "SENT" ? "سحب والغاء الامر" : "الغاء المسودة"}
      </Button>

      <Dialog
        open={action != null}
        onOpenChange={(open) => {
          if (!open && !withdrawMut.isPending) {
            setAction(null);
            setReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {action === "RETURN_TO_DRAFT"
                ? `سحب امر الشراء ${poNumber} الى المسودة`
                : `سحب والغاء امر الشراء ${poNumber}`}
            </DialogTitle>
            <DialogDescription>
              {action === "RETURN_TO_DRAFT"
                ? "يلغي طلب الاعتماد المعلق ويعيد الامر لحالة المسودة لتعديل البنود او الاسعار قبل اعادة الارسال."
                : "يلغي هذا الامر قبل استلام اي بضاعة او تسجيل دفعة ويحرر اي تخصيصات مرتبطة بطلبات الاحتياج."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5 py-1">
            <Label htmlFor={`po-withdraw-reason-${purchaseOrderId}`}>
              سبب السحب (3 احرف على الاقل)
            </Label>
            <Textarea
              id={`po-withdraw-reason-${purchaseOrderId}`}
              rows={3}
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="اكتب سبب سحب او الغاء الامر..."
            />
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={withdrawMut.isPending}
              onClick={() => {
                setAction(null);
                setReason("");
              }}
            >
              تراجع
            </Button>
            <Button
              type="button"
              variant={action === "CANCEL" ? "destructive" : "default"}
              disabled={withdrawMut.isPending || reason.trim().length < 3}
              onClick={() => {
                if (!action) return;
                withdrawMut.mutate({
                  purchaseOrderId,
                  expectedVersion,
                  requestKey,
                  reason: reason.trim(),
                  action,
                });
              }}
            >
              {withdrawMut.isPending
                ? ACTION_LABELS.saving
                : action === "RETURN_TO_DRAFT"
                  ? "تاكيد السحب للمسودة"
                  : "تاكيد الالغاء"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
