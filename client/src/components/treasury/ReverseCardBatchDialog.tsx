import { useEffect, useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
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
import { formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface ReverseCardBatchTarget {
  settlementReference: string;
  amount: string;
}

export interface ReverseCardBatchDialogProps {
  target: ReverseCardBatchTarget | null;
  onClose: () => void;
  onReversed: () => Promise<void> | void;
}

export function ReverseCardBatchDialog({
  target,
  onClose,
  onReversed,
}: ReverseCardBatchDialogProps) {
  const [reason, setReason] = useState("");
  const [clientRequestId, setClientRequestId] = useState(newClientRequestId);

  useEffect(() => {
    if (target) {
      setReason("");
      setClientRequestId(newClientRequestId());
    }
  }, [target]);

  const reverseMut = trpc.cardAccount.reverseBatchSettlement.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تم عكس تصفية دفعة البطاقة المصرفية",
        `المرجع العكسي ${res.reversalReference} — أُعيد الصافي ${formatIqd(res.netTreasuryAmount)} من الخزينة إلى حساب البطاقة`,
      );
      onClose();
      await onReversed();
    },
    onError: (e) => notify.errBig(e),
  });

  function handleSubmit() {
    if (!target) return;
    const trimmed = reason.trim();
    if (trimmed.length < 5) {
      notify.warn("اكتب سببا واضحا لعكس تصفية البطاقة (5 أحرف على الأقل).");
      return;
    }
    reverseMut.mutate({
      settlementReference: target.settlementReference,
      reason: trimmed,
      clientRequestId,
    });
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <DialogHeader>
          <DialogTitle>عكس تصفية دفعة البطاقة المصرفية</DialogTitle>
          <DialogDescription>
            سيُنشأ قيد وإيصالات عكسية متوازنة للدفعة{" "}
            <span className="font-mono" dir="ltr">
              {target?.settlementReference ?? ""}
            </span>{" "}
            بمبلغ {target ? formatIqd(target.amount) : "0"} وإعادة الصافي من خزينة الفرع إلى
            حساب البطاقة مع عكس العمولة المصرفية إن وجدت.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]">
            <AlertTriangle aria-hidden className="size-4 shrink-0 mt-0.5" />
            <span>
              يشترط توفر رصيد كاف في خزينة الفرع يغطي الصافي المودع سابقا، وتسجل العملية
              بالكامل في سجل التدقيق ولا يمكن تكرار عكس نفس الدفعة.
            </span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="reverse-cbs-reason">سبب العكس الموثق (إلزامي)</Label>
            <Textarea
              id="reverse-cbs-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: أُدخل مبلغ التصفية أو عمولة المصرف بالخطأ ويلزم إعادة القيد بالقيمة الصحيحة"
              maxLength={300}
              disabled={reverseMut.isPending}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={reverseMut.isPending}>
            تراجع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={reverseMut.isPending || reason.trim().length < 5}
            onClick={handleSubmit}
          >
            <RotateCcw aria-hidden className="size-4" />
            {reverseMut.isPending ? "جار تنفيذ العكس..." : "تأكيد عكس التصفية"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
