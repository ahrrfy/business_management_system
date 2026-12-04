import { useEffect, useState } from "react";
import { CalendarClock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { currentBaghdadMonth } from "@/lib/businessMonth";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface DeferLoanInstallmentTarget {
  advanceId: number;
  employeeName: string;
  amount: string;
  remaining: string;
  monthlyDeduction: string | null;
  deferredForPeriod?: string | null;
}

export function DeferLoanInstallmentDialog({
  open,
  target,
  defaultPeriod,
  onClose,
  onDeferred,
}: {
  open: boolean;
  target: DeferLoanInstallmentTarget | null;
  defaultPeriod?: string;
  onClose: () => void;
  onDeferred: () => Promise<void> | void;
}) {
  const utils = trpc.useUtils();
  const [period, setPeriod] = useState(
    () => defaultPeriod || currentBaghdadMonth(),
  );
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (!open || !target) return;
    setPeriod(target.deferredForPeriod || defaultPeriod || currentBaghdadMonth());
    setReason("");
  }, [open, target, defaultPeriod]);

  const deferM =
    typeof trpc.payroll?.deferInstallment?.useMutation === "function"
      ? trpc.payroll.deferInstallment.useMutation({
          onSuccess: async (res) => {
            notify.ok(
              res.replayed
                ? `القسط مؤجل مسبقاً لشهر ${res.deferredForPeriod}`
                : `تم تأجيل قسط شهر ${res.deferredForPeriod} وتحديث أي مسودة رواتب مفتوحة`,
            );
            await Promise.all([
              utils?.payroll?.advancesList?.invalidate?.(),
              utils?.payroll?.get?.invalidate?.(),
              utils?.payroll?.list?.invalidate?.(),
            ]);
            onClose();
            await onDeferred();
          },
          onError: (err) => notify.err(err),
        })
      : { mutate: () => undefined, isPending: false };

  const validPeriod = /^\d{4}-(0[1-9]|1[0-2])$/.test(period.trim());
  const validReason =
    reason.trim().length >= 5 && reason.trim().length <= 255;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CalendarClock className="size-4 text-primary" aria-hidden />
            تأجيل قسط قرض شهر واحد
          </DialogTitle>
        </DialogHeader>
        {target && (
          <div className="space-y-3 py-1 text-sm">
            <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1">
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">الموظف</span>
                <strong className="font-semibold">{target.employeeName}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">الرصيد المتبقي للقرض</span>
                <span className="tabular-nums font-medium" dir="ltr">
                  {iqd(target.remaining)} د.ع
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">قيمة القسط الشهري</span>
                <span className="tabular-nums font-medium" dir="ltr">
                  {iqd(target.monthlyDeduction ?? 0)} د.ع
                </span>
              </div>
            </div>

            <div>
              <Label htmlFor="defer-loan-period">الشهر المراد تأجيل قسطه</Label>
              <Input
                id="defer-loan-period"
                type="month"
                dir="ltr"
                className="mt-1 tabular-nums"
                value={period}
                disabled={deferM.isPending}
                onChange={(e) => setPeriod(e.target.value)}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                يُسقط هذا القسط من استقطاعات الشهر المحدد ويُرحّل تلقائياً للأشهر التالية حتى سداد الرصيد.
              </p>
            </div>

            <div>
              <Label htmlFor="defer-loan-reason">
                سبب التأجيل (إلزامي، 5 أحرف على الأقل)
              </Label>
              <Input
                id="defer-loan-reason"
                className="mt-1"
                maxLength={255}
                value={reason}
                disabled={deferM.isPending}
                placeholder="مثال: ظرف عائلي طارئ بموافقة الإدارة"
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={deferM.isPending}>
            إلغاء
          </Button>
          <Button
            disabled={!target || !validPeriod || !validReason || deferM.isPending}
            onClick={() =>
              target &&
              deferM.mutate({
                advanceId: target.advanceId,
                period: period.trim(),
                reason: reason.trim(),
              })
            }
          >
            {deferM.isPending ? "جارٍ التأجيل…" : "تأكيد تأجيل القسط"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
