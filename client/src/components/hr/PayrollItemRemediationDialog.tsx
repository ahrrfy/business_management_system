import { useEffect, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  baghdadTodayYmd,
  CASH_BUCKET_LABELS,
  type LoanCashBucket,
} from "@shared/hr";
import { AppSelect } from "@/components/ui/AppSelect";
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
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface PayrollItemRemediationTarget {
  runId: number;
  itemId: number;
  employeeId: number;
  employeeName: string;
  period: string;
  branchId: number | null;
  gross: string;
  net: string;
  activePaymentEventId: number | null;
  paymentMethod: string | null;
  cashBucket: string | null;
}

export function PayrollItemRemediationDialog({
  open,
  target,
  onClose,
  onSuccess,
}: {
  open: boolean;
  target: PayrollItemRemediationTarget | null;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
}) {
  const [mode, setMode] = useState<"CASH_RETURNED" | "CONVERT_TO_RECEIVABLE">(
    "CASH_RETURNED",
  );
  const [cashBucket, setCashBucket] = useState<LoanCashBucket>("TREASURY");
  const [shiftId, setShiftId] = useState("");
  const [returnedAt, setReturnedAt] = useState(() => baghdadTodayYmd());
  const [referenceNumber, setReferenceNumber] = useState("");
  const [reason, setReason] = useState("");
  const reqIdRef = useRef(newClientRequestId());

  const branchId = target?.branchId != null ? Number(target.branchId) : null;
  const isCashPayment =
    !target?.paymentMethod || target.paymentMethod === "CASH";
  const needsDrawerShift =
    open &&
    Boolean(target?.activePaymentEventId) &&
    mode === "CASH_RETURNED" &&
    isCashPayment &&
    cashBucket === "DRAWER" &&
    branchId != null &&
    branchId > 0;

  const openShiftsQ = trpc.treasury.getOpenShifts.useQuery(
    { branchId: branchId != null && branchId > 0 ? branchId : -1 },
    { enabled: needsDrawerShift },
  );

  useEffect(() => {
    if (open) {
      setMode(target?.activePaymentEventId ? "CASH_RETURNED" : "CASH_RETURNED");
      setCashBucket(target?.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY");
      setShiftId("");
      setReturnedAt(baghdadTodayYmd());
      setReferenceNumber("");
      setReason("");
      reqIdRef.current = newClientRequestId();
    }
  }, [open, target?.itemId, target?.activePaymentEventId, target?.cashBucket]);

  const reverseMut = trpc.hrRemediation.reversePaidPayrollItem.useMutation({
    onSuccess: async (res) => {
      reqIdRef.current = newClientRequestId();
      if (res.mode === "CONVERT_TO_RECEIVABLE") {
        notify.ok("تم عكس استحقاق البند وتحويل صافي الراتب إلى ذمة على الموظف");
      } else if (res.mode === "UNPAID_ACCRUAL_REVERSAL") {
        notify.ok("تم عكس استحقاق بند الراتب غير المدفوع بنجاح");
      } else {
        notify.ok("تم تسجيل إرجاع الراتب وعكس استحقاق البند بنجاح");
      }
      onClose();
      await onSuccess();
    },
    onError: (err) => notify.err(err),
  });

  const reasonTrimmed = reason.trim();
  const drawerMissingShift =
    needsDrawerShift && (!shiftId || Number(shiftId) <= 0);
  const canSubmit =
    Boolean(target) &&
    reasonTrimmed.length >= 5 &&
    !drawerMissingShift &&
    !reverseMut.isPending;

  return (
    <Dialog open={open && !!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            معالجة بند راتب مصحح
            {target ? ` — ${target.employeeName}` : ""}
          </DialogTitle>
        </DialogHeader>
        {target && (
          <div className="space-y-3 py-2 text-sm">
            <div className="rounded border bg-muted/40 p-2.5 text-xs space-y-1">
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">الفترة / البند:</span>
                <span dir="ltr" className="tabular-nums font-medium">
                  {target.period} · #{target.itemId}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">صافي الراتب:</span>
                <strong dir="ltr" className="tabular-nums">
                  {iqd(target.net)} د.ع
                </strong>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">حالة الصرف:</span>
                <span>
                  {target.activePaymentEventId
                    ? `مدفوع (${target.paymentMethod ?? "CASH"})`
                    : "معتمد غير مدفوع"}
                </span>
              </div>
            </div>

            {target.activePaymentEventId && (
              <div className="space-y-1.5">
                <Label htmlFor="item-rem-mode">آلية المعالجة المحاسبية</Label>
                <AppSelect
                  id="item-rem-mode"
                  value={mode}
                  onValueChange={(v) => {
                    setMode(
                      v as "CASH_RETURNED" | "CONVERT_TO_RECEIVABLE",
                    );
                    reqIdRef.current = newClientRequestId();
                  }}
                  className="w-full"
                >
                  <option value="CASH_RETURNED">
                    استرداد المبلغ إلى الخزينة/الدرج وعكس الاستحقاق
                  </option>
                  <option value="CONVERT_TO_RECEIVABLE">
                    لم يُسترد النقد بعد — تحويل الصافي إلى ذمة على الموظف
                  </option>
                </AppSelect>
              </div>
            )}

            {target.activePaymentEventId && mode === "CASH_RETURNED" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="item-rem-date">تاريخ الإرجاع</Label>
                  <Input
                    id="item-rem-date"
                    type="date"
                    value={returnedAt}
                    onChange={(e) => setReturnedAt(e.target.value)}
                  />
                </div>
                {isCashPayment ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="item-rem-bucket">وجهة استلام النقد</Label>
                    <AppSelect
                      id="item-rem-bucket"
                      value={cashBucket}
                      onValueChange={(v) => {
                        setCashBucket(v as LoanCashBucket);
                        setShiftId("");
                      }}
                      className="w-full"
                    >
                      <option value="TREASURY">
                        {CASH_BUCKET_LABELS.TREASURY}
                      </option>
                      <option value="DRAWER">
                        {CASH_BUCKET_LABELS.DRAWER}
                      </option>
                    </AppSelect>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="item-rem-ref">رقم مرجع الاسترداد</Label>
                    <Input
                      id="item-rem-ref"
                      value={referenceNumber}
                      onChange={(e) => setReferenceNumber(e.target.value)}
                      placeholder="اختياري — يُستخدم المرجع الأصلي"
                    />
                  </div>
                )}
              </div>
            )}

            {needsDrawerShift && (
              <div className="space-y-1.5">
                <Label htmlFor="item-rem-shift">الوردية المفتوحة المستلمة للنقد</Label>
                <AppSelect
                  id="item-rem-shift"
                  value={shiftId}
                  onValueChange={setShiftId}
                  className="w-full"
                >
                  <option value="">اختر وردية مفتوحة</option>
                  {(openShiftsQ.data ?? []).map((s) => (
                    <option key={s.shiftId} value={String(s.shiftId)}>
                      {s.userName} — وردية #{s.shiftId}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="item-rem-reason">
                سبب العكس والتوثيق (5 أحرف على الأقل)
              </Label>
              <Textarea
                id="item-rem-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                placeholder="مثال: تصحيح راتب مصروف بعد إنهاء الخدمة أو بدون حضور فعلي..."
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {ACTION_LABELS.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={async () => {
              if (!target) return;
              const ok = await confirm({
                variant: "warning",
                title: `تأكيد معالجة بند الراتب #${target.itemId}`,
                description:
                  mode === "CONVERT_TO_RECEIVABLE" && target.activePaymentEventId
                    ? `سيُعكس استحقاق بند ${target.employeeName} وتُسجّل ذمة ${iqd(target.net)} د.ع على الموظف دون المساس ببنود الموظفين الآخرين.`
                    : `سيُعكس استحقاق بند ${target.employeeName} (${iqd(target.net)} د.ع) بأثر إضافي آمن دون تغيير بصمات الموظفين الآخرين.`,
                confirmText: "تنفيذ المعالجة",
              });
              if (!ok) return;
              reverseMut.mutate({
                runId: target.runId,
                itemId: target.itemId,
                mode,
                reason: reasonTrimmed,
                returnedAt:
                  mode === "CASH_RETURNED" ? returnedAt : undefined,
                cashBucket:
                  mode === "CASH_RETURNED" && isCashPayment
                    ? cashBucket
                    : undefined,
                shiftId:
                  mode === "CASH_RETURNED" &&
                  isCashPayment &&
                  cashBucket === "DRAWER" &&
                  shiftId
                    ? Number(shiftId)
                    : undefined,
                referenceNumber: referenceNumber.trim() || undefined,
                clientRequestId: reqIdRef.current,
              });
            }}
          >
            {reverseMut.isPending ? ACTION_LABELS.processing : "تنفيذ المعالجة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
