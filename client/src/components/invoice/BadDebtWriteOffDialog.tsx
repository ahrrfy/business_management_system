import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Textarea } from "@/components/ui/textarea";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { AlertTriangle } from "lucide-react";
import { useEffect, useState } from "react";

interface BadDebtWriteOffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  invoiceId: number;
  invoiceNumber: string;
  customerName: string | null;
  remainingDue: string;
  onSuccess: () => void;
}

export function BadDebtWriteOffDialog({
  open,
  onOpenChange,
  invoiceId,
  invoiceNumber,
  customerName,
  remainingDue,
  onSuccess,
}: BadDebtWriteOffDialogProps) {
  const [amount, setAmount] = useState(remainingDue);
  const [reason, setReason] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  useEffect(() => {
    if (open) {
      setAmount(remainingDue);
      setReason("");
      setRequestId(crypto.randomUUID());
    }
  }, [open, remainingDue, invoiceId]);

  const mut = trpc.sales.writeOffBadDebt.useMutation({
    onSuccess: (res) => {
      notify.ok(
        `تم شطب ${iqd(res.writtenOffAmount)} د.ع كدين معدوم على الفاتورة ${invoiceNumber}`,
      );
      onOpenChange(false);
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  const maxDue = D(remainingDue || "0");
  const amt = D(amount || "0");
  const validAmount = amt.gt(0) && amt.lte(maxDue);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>شطب دين معدوم (محكوم للمالك)</DialogTitle>
          <DialogDescription>
            فاتورة {invoiceNumber}
            {customerName ? ` — العميل: ${customerName}` : ""} · المتبقي المفتوح:{" "}
            <span dir="ltr" className="font-bold tabular-nums">
              {iqd(remainingDue)}
            </span>{" "}
            د.ع
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 flex items-start gap-2 text-[var(--sem-warn)]">
            <AlertTriangle className="size-4 shrink-0 mt-0.5" aria-hidden />
            <div className="space-y-1">
              <div className="font-bold">الأثر المحاسبي وعلى العمولات:</div>
              <ul className="list-disc pr-4 space-y-0.5">
                <li>يُسجّل قيد متوازن: مدين <b>خسائر (327)</b> / دائن <b>ذمم العملاء</b> وتنخفض ذمة العميل فوراً.</li>
                <li>يُستردّ أثر المبلغ المشطوب من عمولات البائع في خطط <b>صافي المبيعات</b> و<b>صافي الربح</b> (ولا يتأثر أساس المحصّل).</li>
                <li>هذا الإجراء محظور على الفواتير التي ما زالت في عهدة توصيل نشطة.</li>
              </ul>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="bad-debt-amount" className="font-medium">مبلغ الشطب (د.ع)</label>
            <MoneyInput
              id="bad-debt-amount"
              value={amount}
              onChange={setAmount}
              ariaLabel="مبلغ شطب الدين المعدوم"
              className="tabular-nums"
            />
            {!validAmount && (
              <p className="text-xs text-destructive">
                المبلغ يجب أن يكون أكبر من صفر ولا يتجاوز المتبقي ({iqd(remainingDue)} د.ع).
              </p>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="bad-debt-reason" className="font-medium">سبب الشطب الإلزامي (توثيق تدقيقي)</label>
            <Textarea
              id="bad-debt-reason"
              aria-label="سبب الشطب الإلزامي"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={240}
              placeholder="مثال: تعذّر التحصيل بعد استنفاد كافة المتابعات وموافقة الإدارة العليا…"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mut.isPending}>
            إلغاء
          </Button>
          <Button
            variant="destructive"
            disabled={mut.isPending || !validAmount || reason.trim().length < 5}
            onClick={() =>
              mut.mutate({
                invoiceId,
                amount: amt.toFixed(2),
                reason: reason.trim(),
                clientRequestId: requestId,
              })
            }
          >
            {mut.isPending ? "جارٍ التنفيذ…" : "تأكيد شطب الدين المعدوم"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
