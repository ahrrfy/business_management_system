import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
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
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface ShortageAdvanceWaiverTarget {
  advanceId: number;
  employeeName: string;
  remaining: string;
  receiptReferenceNumber?: string | null;
}

export function isSystemShortageAdvance(row: {
  sourceType?: string | null;
  receiptReferenceNumber?: string | null;
}): boolean {
  if (row.sourceType !== "OTHER_DEDUCTION") return false;
  const ref = row.receiptReferenceNumber ?? "";
  return ref.startsWith("SV-") || ref.startsWith("CV-");
}

export interface ShortageAdvanceWaiverDialogProps {
  target: ShortageAdvanceWaiverTarget | null;
  onClose: () => void;
  onWaived: () => Promise<void> | void;
}

export function ShortageAdvanceWaiverDialog({
  target,
  onClose,
  onWaived,
}: ShortageAdvanceWaiverDialogProps) {
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (target) setReason("");
  }, [target]);

  const waiveMut = trpc.payroll.advanceWaiveShortage.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم إعفاء ذمة العجز بمبلغ ${iqd(res.waivedAmount)} د.ع بقيد تسوية متوازن على حساب الخسائر.`,
      );
      onClose();
      await onWaived();
    },
    onError: (e) => notify.err(e),
  });

  function handleSubmit() {
    if (!target) return;
    const trimmed = reason.trim();
    if (trimmed.length < 5) {
      notify.warn("اكتب سببا واضحا لإعفاء ذمة العجز (5 أحرف على الأقل).");
      return;
    }
    waiveMut.mutate({ advanceId: target.advanceId, reason: trimmed });
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <DialogHeader>
          <DialogTitle>إعفاء المالك من ذمة عجز الصندوق</DialogTitle>
          <DialogDescription>
            سيُغلق المتبقي بذمة الموظف ({target?.employeeName ?? ""}) بمبلغ{" "}
            {target ? iqd(target.remaining) : "0"} د.ع بقيد محاسبي متوازن على حساب الخسائر
            مع الاحتفاظ بالإيصال الأصلي ({target?.receiptReferenceNumber ?? "—"}) وسجل التدقيق.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]">
            <ShieldAlert aria-hidden className="size-4 shrink-0 mt-0.5" />
            <span>
              هذا الإجراء مقتصر على المالك النشط فقط ولا يمس درج النقدية أو الخزينة، بل يحول
              رصيد العجز المتبقي إلى مصروف خسائر العجز بشكل قابل للتدقيق.
            </span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="shortage-waiver-reason">سبب الإعفاء الموثق (إلزامي)</Label>
            <Textarea
              id="shortage-waiver-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: ثبت بعد المراجعة أن الفارق ناتج عن خطأ جرد سابق وأُعفي الموظف بقرار المالك"
              maxLength={255}
              disabled={waiveMut.isPending}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={waiveMut.isPending}>
            تراجع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={waiveMut.isPending || reason.trim().length < 5}
            onClick={handleSubmit}
          >
            {waiveMut.isPending ? "جار تسجيل الإعفاء..." : "اعتماد إعفاء العجز"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
