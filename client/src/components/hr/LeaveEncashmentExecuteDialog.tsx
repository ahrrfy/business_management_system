import { useEffect, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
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
import { currentBaghdadMonth } from "@/lib/businessMonth";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc } from "@/lib/trpc";

export function LeaveEncashmentExecuteDialog({
  open,
  employeeId,
  branchId,
  unusedDays,
  dailyWageStr,
  isOwner,
  can,
  onClose,
  onCompleted,
}: {
  open: boolean;
  employeeId: number;
  branchId?: number | null;
  unusedDays: number;
  dailyWageStr: string | number;
  isOwner: boolean;
  can: (path: string) => boolean;
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}) {
  const printVoucher = useSafeHrVoucherPrinter(can);
  const [daysText, setDaysText] = useState("1");
  const [disbursementType, setDisbursementType] = useState<
    "PAYROLL_ADDITION" | "DIRECT_PAYOUT"
  >("PAYROLL_ADDITION");
  const [printMode, setPrintMode] = useState<"thermal" | "a4">("thermal");
  const [payrollPeriod, setPayrollPeriod] = useState(() =>
    currentBaghdadMonth(),
  );
  const [reason, setReason] = useState("");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const reqIdRef = useRef<string>(newClientRequestId());
  const dailyWage = D(dailyWageStr ?? 0);

  useEffect(() => {
    if (!open) return;
    reqIdRef.current = newClientRequestId();
    setDaysText(unusedDays > 0 ? String(Math.min(unusedDays, 5)) : "1");
    setDisbursementType("PAYROLL_ADDITION");
    setPayrollPeriod(currentBaghdadMonth());
    setReason("");
    setRail(createInitialEmployeePaymentRailValue(isOwner));
  }, [open, unusedDays, isOwner]);

  const executeMut = trpc.hrEnterprise.leaveEncashment.execute.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.status === "PAID"
          ? "تم صرف تعويض الإجازات مباشرة وتخفيض رصيد الإجازات السنوية"
          : "تم اعتماد تعويض الإجازات وإدراجه لمسيّر الرواتب المختار",
      );
      onClose();
      await onCompleted();
      const rid = (res as { receiptId?: number | null })?.receiptId;
      if (res.status === "PAID" && rid) {
        await printVoucher(rid, undefined, printMode);
      }
    },
    onError: (err) => notify.err(err),
  });

  const parsedDays = Number(daysText);
  const daysValid =
    Number.isInteger(parsedDays) &&
    parsedDays >= 1 &&
    parsedDays <= unusedDays &&
    dailyWage.gt(0);
  const computedPayout = daysValid
    ? round2(dailyWage.times(parsedDays)).toFixed(2)
    : "0.00";
  const railValid = isEmployeePaymentRailValid(rail);
  const nonOwnerDisallowedDirectRail =
    disbursementType === "DIRECT_PAYOUT" &&
    !isOwner &&
    !(rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER");

  const canSubmit =
    can("hrEnterprise.leaveEncashment.execute") &&
    daysValid &&
    !executeMut.isPending &&
    (disbursementType === "PAYROLL_ADDITION"
      ? /^\d{4}-(0[1-9]|1[0-2])$/.test(payrollPeriod)
      : railValid && !nonOwnerDisallowedDirectRail);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit) return;
            executeMut.mutate({
              employeeId,
              days: parsedDays,
              disbursementType,
              payrollPeriod:
                disbursementType === "PAYROLL_ADDITION" ? payrollPeriod : null,
              reason: reason.trim() || null,
              ...(disbursementType === "DIRECT_PAYOUT"
                ? {
                    paymentMethod: rail.paymentMethod,
                    cashBucket:
                      rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                    shiftId:
                      rail.paymentMethod === "CASH" &&
                      rail.cashBucket === "DRAWER"
                        ? rail.shiftId
                        : null,
                    referenceNumber:
                      rail.paymentMethod !== "CASH"
                        ? rail.referenceNumber.trim() || null
                        : null,
                    cardLastFour:
                      rail.paymentMethod === "CARD"
                        ? rail.cardLastFour.trim() || null
                        : null,
                  }
                : {}),
              clientRequestId: reqIdRef.current,
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>تنفيذ تعويض رصيد الإجازات السنوية</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="encash-days">
                  عدد الأيام المراد تعويضها (المتاح: {unusedDays})
                </Label>
                <Input
                  id="encash-days"
                  type="number"
                  min={1}
                  max={Math.max(1, unusedDays)}
                  step={1}
                  dir="ltr"
                  className="tabular-nums"
                  value={daysText}
                  onChange={(e) => {
                    reqIdRef.current = newClientRequestId();
                    setDaysText(e.target.value);
                  }}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label>مبلغ التعويض المحتسب</Label>
                <div
                  dir="ltr"
                  className="h-9 rounded-md border bg-muted/40 px-3 flex items-center justify-end font-bold tabular-nums text-primary"
                >
                  {iqd(computedPayout)}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="encash-mode">قناة التنفيذ</Label>
              <AppSelect
                id="encash-mode"
                value={disbursementType}
                onValueChange={(v) => {
                  reqIdRef.current = newClientRequestId();
                  setDisbursementType(
                    v as "PAYROLL_ADDITION" | "DIRECT_PAYOUT",
                  );
                }}
              >
                <option value="PAYROLL_ADDITION">
                  إضافة لبند تعويض الإجازات في مسيّر الرواتب الشهري
                </option>
                <option value="DIRECT_PAYOUT">
                  صرف مالي مباشر (سند صرف وقيد فوري)
                </option>
              </AppSelect>
            </div>

            {disbursementType === "PAYROLL_ADDITION" ? (
              <div className="space-y-1.5">
                <Label htmlFor="encash-period">شهر مسيّر الرواتب</Label>
                <Input
                  id="encash-period"
                  type="month"
                  dir="ltr"
                  className="tabular-nums"
                  value={payrollPeriod}
                  onChange={(e) => {
                    reqIdRef.current = newClientRequestId();
                    setPayrollPeriod(e.target.value);
                  }}
                  required
                />
              </div>
            ) : (
              <>
                <EmployeePaymentRailFields
                  idPrefix="leave-encash"
                  direction="OUT"
                  branchId={branchId ?? null}
                  amount={computedPayout}
                  isOwner={isOwner}
                  value={rail}
                  onChange={(nextRail) => {
                    reqIdRef.current = newClientRequestId();
                    setRail(nextRail);
                  }}
                />
                {nonOwnerDisallowedDirectRail && (
                  <p
                    role="status"
                    className="rounded border bg-muted/40 p-2 text-xs text-muted-foreground"
                  >
                    الصرف المباشر لغير المالك متاح نقداً من درج ورديتك المفتوحة
                    فقط؛ اختر درج الوردية أو حوّل القناة لإضافة مسيّر الرواتب.
                  </p>
                )}
                {!nonOwnerDisallowedDirectRail && (
                  <div className="space-y-1.5">
                    <Label htmlFor="encash-print-mode">صيغة طباعة سند الصرف</Label>
                    <AppSelect
                      id="encash-print-mode"
                      value={printMode}
                      onValueChange={(v) => setPrintMode(v as "thermal" | "a4")}
                    >
                      <option value="thermal">إيصال حراري 80مم</option>
                      <option value="a4">سند رسمي A4</option>
                    </AppSelect>
                  </div>
                )}
              </>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="encash-reason">ملاحظة / سبب التعويض</Label>
              <Textarea
                id="encash-reason"
                rows={2}
                placeholder="تعويض رصيد إجازات متراكم بموجب طلب الموظف..."
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {ACTION_LABELS.cancel}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {executeMut.isPending
                ? ACTION_LABELS.saving
                : disbursementType === "DIRECT_PAYOUT"
                  ? "اعتماد وصرف فوري"
                  : "اعتماد وإدراج للمسيّر"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
