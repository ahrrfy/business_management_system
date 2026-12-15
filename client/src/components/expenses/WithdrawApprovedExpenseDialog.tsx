import { useState } from "react";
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

export function WithdrawApprovedExpenseDialog({
  expense,
  onClose,
  onSuccess,
}: {
  expense: { id: number; amount: string; description?: string | null } | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [reason, setReason] = useState("");
  const mut = trpc.expenses.withdrawApproved.useMutation({
    onSuccess: () => {
      notify.ok("تم سحب اعتماد المصروف بنجاح قبل الصرف");
      setReason("");
      onClose();
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open={expense != null} onOpenChange={(o) => { if (!o && !mut.isPending) { setReason(""); onClose(); } }}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>سحب اعتماد مصروف قبل الصرف #{expense?.id}</DialogTitle>
          <DialogDescription>
            هذا المصروف معتمد بانتظار التنفيذ النقدي ولم يُصرف بعد. سحب الاعتماد يغلقه بـ 0 أثر مالي.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="withdraw-exp-reason">سبب سحب الاعتماد (5 أحرف على الأقل)</Label>
          <Textarea
            id="withdraw-exp-reason"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="اكتب سبب سحب الاعتماد قبل صرف المبلغ..."
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={mut.isPending}>
            تراجع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!expense || mut.isPending || reason.trim().length < 5}
            onClick={() => {
              if (!expense) return;
              mut.mutate({ expenseId: expense.id, reason: reason.trim() });
            }}
          >
            سحب الاعتماد
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
