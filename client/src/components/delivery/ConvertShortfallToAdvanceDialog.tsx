import { useState } from "react";
import { ArrowLeftRight } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { MoneyInput } from "@/components/form/MoneyInput";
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
import { confirm } from "@/lib/confirm";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type Party = RouterOutputs["delivery"]["listParties"][number];

export function ConvertShortfallToAdvanceDialog({
  party,
  defaultBranchId,
  onClose,
  onDone,
}: {
  party: Party;
  defaultBranchId?: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const initialBalance = D(party.currentBalance ?? 0);
  const initialAmount = initialBalance.gt(0)
    ? round2(initialBalance).toFixed(2)
    : "";
  const [amount, setAmount] = useState(initialAmount);
  const [monthlyDeduction, setMonthlyDeduction] = useState(initialAmount);
  const [reason, setReason] = useState("");
  const [reqId] = useState(() => crypto.randomUUID());

  const convertMut = trpc.delivery.convertShortfallToAdvance.useMutation({
    onSuccess: (res) => {
      notify.ok(
        "حُوِّل عجز التوصيل إلى ذمة راتب على الموظف",
        `سلفة استقطاع #${res.advanceId} · المتبقي بعهدة المندوب: ${fmt(res.partyBalanceAfter)} د.ع`,
      );
      onDone();
    },
    onError: (err) => notify.err(err),
  });

  const amountVal = moneyInput(amount);
  const deductionVal = moneyInput(monthlyDeduction);
  const missingLinkedUser = !party.hasLinkedDriverUser && party.userId == null;
  const amountValid =
    /^\d+(\.\d{1,2})?$/.test(amount) && amountVal.gt(0);
  const deductionValid =
    !monthlyDeduction.trim() ||
    (/^\d+(\.\d{1,2})?$/.test(monthlyDeduction) &&
      deductionVal.gt(0) &&
      deductionVal.lte(amountVal));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (missingLinkedUser) {
      notify.err("هذا المندوب غير مرتبط بحساب مستخدم/ملف موظف");
      return;
    }
    if (!amountValid || !deductionValid || reason.trim().length < 3) {
      notify.err("يرجى التحقق من المبلغ والقسط الشهري وكتابة سبب موثّق");
      return;
    }
    const ok = await confirm({
      variant: "warning",
      title: "تحويل عجز التوصيل إلى سلفة موظف",
      description: `سيُخفَّض عجز عهدة «${party.name}» بمبلغ ${fmt(amount)} د.ع ويُقيَّد ذمة استقطاع راتب (OTHER_DEDUCTION) على ملفه الوظيفي مع مزامنة أي مسودة راتب مفتوحة.`,
      confirmText: "تأكيد التحويل للراتب",
    });
    if (!ok) return;

    convertMut.mutate({
      partyId: party.id,
      branchId: party.branchId ?? defaultBranchId ?? undefined,
      amount,
      monthlyDeduction: monthlyDeduction.trim() ? monthlyDeduction : null,
      reason: reason.trim(),
      clientRequestId: reqId,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-1.5">
              <ArrowLeftRight aria-hidden className="size-4 text-primary" />
              تحويل عجز «{party.name}» إلى سلفة راتب
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            <p className="text-xs text-muted-foreground">
              العهدة الحالية المسجّلة:{" "}
              <span dir="ltr" className="font-bold tabular-nums">
                {fmt(party.currentBalance)} د.ع
              </span>
              . يُحوَّل العجز المصنّف المفتوح فقط إلى سلفة موظف دون حركة نقد في
              الدرج.
            </p>
            {missingLinkedUser && (
              <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
                هذا المندوب غير مرتبط بحساب مستخدم/ملف موظف؛ اربط المندوب بملف موظف أولاً قبل تحويل العجز إلى سلفة راتب.
              </p>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="conv-shortfall-amt">
                مبلغ العجز المراد تحويله (د.ع)
              </Label>
              <MoneyInput
                id="conv-shortfall-amt"
                value={amount}
                onChange={(next) => {
                  setAmount(next);
                  if (monthlyDeduction === amount) setMonthlyDeduction(next);
                }}
                ariaLabel="مبلغ العجز المراد تحويله"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="conv-shortfall-monthly">
                الاستقطاع الشهري من الراتب (د.ع)
              </Label>
              <MoneyInput
                id="conv-shortfall-monthly"
                value={monthlyDeduction}
                onChange={setMonthlyDeduction}
                ariaLabel="الاستقطاع الشهري من الراتب"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="conv-shortfall-reason">
                سبب وبيان التحويل (يظهر في قسيمة الراتب)
              </Label>
              <Textarea
                id="conv-shortfall-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder="إقرار المندوب باستقطاع عجز التوصيل من الراتب..."
                required
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              إلغاء
            </Button>
            <Button
              type="submit"
              disabled={
                missingLinkedUser ||
                convertMut.isPending ||
                !amountValid ||
                !deductionValid ||
                reason.trim().length < 3
              }
            >
              {convertMut.isPending ? ACTION_LABELS.saving : "تحويل إلى سلفة"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
