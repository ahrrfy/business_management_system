import { useEffect, useState } from "react";
import { CashCounter } from "@/components/CashCounter";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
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
import { D, fmtAr, formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import {
  SHIFT_VARIANCE_CODES,
  SHIFT_VARIANCE_LABELS,
  type ShiftVarianceCode,
} from "@shared/shiftCashGovernance";

export interface RecountShiftTarget {
  id: number;
  userName?: string | null;
  expectedCash: string | null;
  countedCash: string | null;
  variance: string | null;
}

export function ShiftRecountDialog({
  target,
  onClose,
  onRecounted,
}: {
  target: RecountShiftTarget | null;
  onClose: () => void;
  onRecounted: () => Promise<void> | void;
}) {
  const [countedCash, setCountedCash] = useState("");
  const [breakdown, setBreakdown] = useState<Record<number, number>>({});
  const [useCounter, setUseCounter] = useState(false);
  const [varianceCode, setVarianceCode] =
    useState<ShiftVarianceCode>("COUNT_ERROR");
  const [recountReason, setRecountReason] = useState("");
  const [clientRequestId, setClientRequestId] = useState(newClientRequestId);

  useEffect(() => {
    setClientRequestId(newClientRequestId());
  }, [countedCash, varianceCode, recountReason]);

  useEffect(() => {
    if (target) {
      setCountedCash(target.countedCash ?? "0");
      setBreakdown({});
      setUseCounter(false);
      setVarianceCode("COUNT_ERROR");
      setRecountReason("");
      setClientRequestId(newClientRequestId());
    }
  }, [target]);

  const recountM = trpc.shifts.recountClosed.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تم تصحيح عدّ الوردية وتحديث الخزينة ذرياً",
        `المعدود الجديد: ${formatIqd(res.countedCash)} — الفرق: ${formatIqd(res.variance)}`,
      );
      await onRecounted();
    },
    onError: (err) => notify.errBig(err),
  });

  if (!target) return null;

  const expected = D(target.expectedCash ?? "0");
  const oldCounted = D(target.countedCash ?? "0");
  const nextCounted = countedCash.trim() !== "" ? D(countedCash) : null;
  const nextVariance =
    nextCounted != null ? nextCounted.minus(expected) : null;
  const delta = nextCounted != null ? nextCounted.minus(oldCounted) : null;
  const hasVariance =
    nextVariance != null && nextVariance.abs().gt("0.005");
  const needsBreakdown =
    hasVariance &&
    nextCounted != null &&
    nextCounted.gt(0) &&
    Object.keys(breakdown).length === 0;

  const canSubmit =
    nextCounted != null &&
    nextCounted.gte(0) &&
    delta != null &&
    !delta.isZero() &&
    recountReason.trim().length >= 5 &&
    !needsBreakdown &&
    !recountM.isPending;

  return (
    <Dialog
      open={target != null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            إعادة عدّ وتصحيح وردية مغلقة بالخطأ #{target.id}
          </DialogTitle>
          <DialogDescription>
            تصحيح محكوم للمالك أو المدير قبل إقفال اليوم — يعدّل النقد المعدود
            وفرق الوردية وتسوية الخزينة ذرياً مع توثيق كامل في سجل التدقيق.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-3 gap-2 rounded-md border bg-muted/30 p-2.5 text-center">
            <div>
              <div className="text-muted-foreground">المتوقَّع بالنظام</div>
              <div className="mt-0.5 font-bold tabular-nums" dir="ltr">
                {fmtAr(expected.toFixed(2))}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">المعدود السابق</div>
              <div className="mt-0.5 font-bold tabular-nums" dir="ltr">
                {fmtAr(oldCounted.toFixed(2))}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">الفرق الجديد</div>
              <div
                className={`mt-0.5 font-bold tabular-nums ${
                  nextVariance == null || nextVariance.isZero()
                    ? "text-money-positive"
                    : "text-money-negative"
                }`}
                dir="ltr"
              >
                {nextVariance != null ? fmtAr(nextVariance.toFixed(2)) : "—"}
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label>النقد المعدود الفعلي الصحيح (د.ع) *</Label>
              <button
                type="button"
                onClick={() => setUseCounter((v) => !v)}
                className="text-[11px] font-semibold text-primary underline"
              >
                {useCounter ? "إدخال مباشر" : "فتح عدّاد الفئات النقدية"}
              </button>
            </div>
            {useCounter || hasVariance ? (
              <CashCounter
                value={breakdown}
                onChange={(counts, total) => {
                  setBreakdown(counts);
                  setCountedCash(total);
                }}
                disabled={recountM.isPending}
              />
            ) : (
              <MoneyInput
                value={countedCash}
                onChange={setCountedCash}
                ariaLabel="النقد المعدود الفعلي الصحيح"
                placeholder="0"
              />
            )}
            {needsBreakdown && (
              <p className="text-[11px] text-destructive">
                عند وجود فرق نقدي غير صفري يجب إدخال عدّ الفئات النقدية أعلاه كدليل مادي.
              </p>
            )}
          </div>

          {hasVariance && (
            <div className="space-y-1">
              <Label>تصنيف سبب الفرق النقدي *</Label>
              <AppSelect
                className="h-9"
                value={varianceCode}
                onValueChange={(v) => setVarianceCode(v as ShiftVarianceCode)}
              >
                {SHIFT_VARIANCE_CODES.map((code) => (
                  <option key={code} value={code}>
                    {SHIFT_VARIANCE_LABELS[code]}
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          <div className="space-y-1">
            <Label>سبب إعادة العدّ والتصحيح (للسجل التدقيقي) *</Label>
            <Textarea
              rows={2}
              maxLength={500}
              value={recountReason}
              onChange={(e) => setRecountReason(e.target.value)}
              placeholder="مثال: خطأ إدخال رقم من الكاشير عند الإغلاق وتمت مطابقة الفئات الفعليّة بحضور المدير…"
            />
          </div>

          {delta != null && !delta.isZero() && (
            <div className="rounded-md border border-primary/25 bg-primary/5 px-3 py-2 text-[11px] font-medium">
              الأثر المالي على الخزينة:{" "}
              {delta.gt(0)
                ? `سيُورَّد فرق إضافي قدره ${formatIqd(delta.toFixed(2))} إلى الخزينة`
                : `سيُخصم فرق قدره ${formatIqd(delta.abs().toFixed(2))} من الخزينة لتصحيح التوريد السابق`}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={recountM.isPending}>
            إلغاء
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() => {
              if (!nextCounted) return;
              const serializedBreakdown =
                Object.keys(breakdown).length > 0
                  ? Object.fromEntries(
                      Object.entries(breakdown).map(([k, v]) => [String(k), v]),
                    )
                  : undefined;
              recountM.mutate({
                shiftId: target.id,
                countedCash: nextCounted.toFixed(2),
                countedBreakdown: serializedBreakdown,
                varianceReasonCode: hasVariance ? varianceCode : null,
                varianceReason: hasVariance ? recountReason.trim() : null,
                recountReason: recountReason.trim(),
                clientRequestId,
              });
            }}
          >
            {recountM.isPending ? "جارٍ التصحيح…" : "اعتماد إعادة العدّ والتصحيح"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
