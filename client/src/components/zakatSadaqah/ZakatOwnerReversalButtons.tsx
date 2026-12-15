import { useState } from "react";
import { RotateCcw, XCircle } from "lucide-react";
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

export function VoidZakatAssessmentButton({
  assessmentId,
  assessmentNumber,
  onSuccess,
}: {
  assessmentId: number;
  assessmentNumber: string;
  onSuccess: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const mut = trpc.zakatSadaqah.voidAssessment.useMutation({
    onSuccess: () => {
      notify.ok(`تم إبطال شهادة الزكاة (${assessmentNumber}) وعكس قيد الاستحقاق`);
      setOpen(false);
      setReason("");
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <>
      <Button type="button" size="sm" variant="destructive" onClick={() => setOpen(true)} className="gap-1">
        <XCircle className="size-3.5" aria-hidden />
        إبطال الشهادة
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!mut.isPending) setOpen(o); }}>
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle>إبطال شهادة الزكاة — {assessmentNumber}</DialogTitle>
            <DialogDescription>
              متاح للمالك فقط قبل صرف أي دفعة. سيعكس النظام قيد استحقاق حقوق الملكية ذرياً.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`void-zk-${assessmentId}`}>سبب الإبطال (5 أحرف على الأقل)</Label>
            <Textarea
              id={`void-zk-${assessmentId}`}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="اكتب سبب إبطال الشهادة..."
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
              onClick={() => mut.mutate({ assessmentId, reason: reason.trim() })}
            >
              تأكيد الإبطال
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ReverseCharityDisbursementButton({
  disbursementId,
  voucherLabel,
  onSuccess,
}: {
  disbursementId: number;
  voucherLabel: string;
  onSuccess: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const mut = trpc.zakatSadaqah.reverseDisbursement.useMutation({
    onSuccess: () => {
      notify.ok(`تم عكس دفعة الصرف (${voucherLabel}) وإعادة المبلغ للمصدر`);
      setOpen(false);
      setReason("");
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)} className="gap-1 text-destructive">
        <RotateCcw className="size-3.5" aria-hidden />
        عكس الصرف
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!mut.isPending) setOpen(o); }}>
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle>عكس دفعة صرف — {voucherLabel}</DialogTitle>
            <DialogDescription>
              متاح للمالك فقط. سينشئ النظام سند رد وقيد عكس محاسبي ويعيد الرصيد المستحق ذرياً.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`rev-disb-${disbursementId}`}>سبب العكس (5 أحرف على الأقل)</Label>
            <Textarea
              id={`rev-disb-${disbursementId}`}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: صرف بمبلغ خاطئ أو تحويل لمستفيد خاطئ..."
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
              onClick={() => mut.mutate({ disbursementId, reason: reason.trim() })}
            >
              تأكيد العكس
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
