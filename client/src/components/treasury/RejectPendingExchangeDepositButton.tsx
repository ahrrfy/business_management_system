import { useState } from "react";
import { XCircle } from "lucide-react";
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
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";

export function RejectPendingExchangeDepositButton({
  txnId,
  txnNumber,
  disabled,
  onSuccess,
}: {
  txnId: number;
  txnNumber: string;
  disabled?: boolean;
  onSuccess: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const mut = trpc.exchange.rejectPendingDeposit.useMutation({
    onSuccess: () => {
      notify.ok(`تم إلغاء الإيداع المعلق (${txnNumber}) وإغلاق الإيصال المرتبط`);
      setOpen(false);
      setReason("");
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="destructive"
        disabled={disabled || mut.isPending}
        onClick={() => setOpen(true)}
        className="gap-1.5"
      >
        <XCircle className="h-3.5 w-3.5" aria-hidden />
        إلغاء إيداع معلق
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!mut.isPending) setOpen(o); }}>
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle>إلغاء إيداع صيرفة معلق — {txnNumber}</DialogTitle>
            <DialogDescription>
              سيُلغى طلب الإيداع المعلق ويُغلق الإيصال المرتبط به ذرياً دون التأثير على رصيد الصيرفة أو الخزينة.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`rej-ex-${txnId}`}>سبب الإلغاء (5 أحرف على الأقل)</Label>
            <Textarea
              id={`rej-ex-${txnId}`}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="اكتب سبب إلغاء هذا الإيداع المعلق..."
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={mut.isPending}>
              تراجع
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={mut.isPending || reason.trim().length < 5}
              onClick={() => mut.mutate({ txnId, reason: reason.trim() })}
            >
              تأكيد الإلغاء
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
