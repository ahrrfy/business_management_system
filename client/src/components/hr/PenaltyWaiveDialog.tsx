import { useEffect, useState } from "react";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { iqd } from "@/lib/hr/ui";
import { D, moneyInput } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

export interface PenaltyWaiveTarget {
  id: number;
  decisionNumber: string;
  remainingAmount: string;
}

export function PenaltyWaiveDialog({
  target,
  onClose,
  employeeId,
}: {
  target: PenaltyWaiveTarget | null;
  onClose: () => void;
  employeeId: number;
}) {
  const utils = trpc.useUtils();
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (target) {
      setAmount(target.remainingAmount);
      setReason("");
    }
  }, [target]);

  const waiveMut = trpc.hrEnterprise.penalties.waiveRemaining.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        D(res.remainingAmount).isZero()
          ? "تم إعفاء كامل الرصيد المتبقي من العقوبة ومزامنة المسودة"
          : `تم تسجيل الإعفاء الجزئي وتحديث المتبقي (${iqd(res.remainingAmount)})`,
      );
      onClose();
      await Promise.all([
        utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
        utils.payroll.list.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const maxRem = target ? D(target.remainingAmount) : D(0);
  const trimmedAmount = amount.trim();
  const isAmountFormatValid = trimmedAmount === "" || /^\d+(\.\d{1,2})?$/.test(trimmedAmount);
  const entered = trimmedAmount === "" ? maxRem : moneyInput(trimmedAmount);
  const validAmount = isAmountFormatValid && entered.gt(0) && entered.lte(maxRem);
  const validReason = reason.trim().length >= 5;

  return (
    <Dialog
      open={target != null}
      onOpenChange={(next) => {
        if (!next && !waiveMut.isPending) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>إعفاء المتبقي من العقوبة — {target?.decisionNumber}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2 text-sm">
          <div className="rounded border p-2.5 text-xs space-y-1 bg-muted/40">
            <div>
              الرصيد المتبقي غير المحصّل:{" "}
              <strong dir="ltr" className="tabular-nums">
                {target ? iqd(target.remainingAmount) : "—"}
              </strong>
            </div>
            <p className="text-muted-foreground">
              يُخفّض الإعفاء الرصيد المتبقي للقرار فوراً ويحدّث أي مسودة مسيّر رواتب مفتوحة مع توثيق القرار في سجل
              التدقيق.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="penalty-waive-amount">
              مبلغ الإعفاء (د.ع) — اتركه مطابقاً للمتبقي للإعفاء الكامل
            </Label>
            <MoneyInput id="penalty-waive-amount" value={amount} onChange={setAmount} decimals={2} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="penalty-waive-reason">سبب الإعفاء الموثق (5 أحرف على الأقل)</Label>
            <Textarea
              id="penalty-waive-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={255}
              placeholder="اكتب مبرر إعفاء المالك للمتبقي من العقوبة"
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={waiveMut.isPending} onClick={onClose}>
            تراجع
          </Button>
          <Button
            type="button"
            disabled={!target || !validAmount || !validReason || waiveMut.isPending}
            onClick={() => {
              if (!target || !validAmount || !validReason) return;
              waiveMut.mutate({
                id: target.id,
                amount: amount.trim() === "" ? undefined : amount.trim(),
                reason: reason.trim(),
              });
            }}
          >
            {waiveMut.isPending ? ACTION_LABELS.saving : "اعتماد إعفاء المتبقي"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
