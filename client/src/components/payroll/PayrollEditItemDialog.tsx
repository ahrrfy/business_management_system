import { useState } from "react";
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
import { iqd } from "@/lib/hr/ui";
import { D, moneyInput, round2 } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import {
  normalizeToPayslipDto,
  type PayrollPenaltyProjection,
  type PayslipDto,
} from "@/lib/payrollPayslipBreakdown";
import { PayslipDocument } from "@/components/payroll/PayslipDocument";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Printer } from "lucide-react";
import { printPayslipThermal } from "@/lib/printing/printPayslip";
import { notify } from "@/lib/notify";

export type PayrollRunItemRow =
  NonNullable<RouterOutputs["payroll"]["get"]>["items"][number];

export interface PayrollEditItemDialogProps {
  item: PayrollRunItemRow | null;
  onClose: () => void;
  onSave: (overtime: string, manualWageReduction: string, note: string) => void;
  saving: boolean;
}

export function PayrollEditItemDialog({
  item,
  onClose,
  onSave,
  saving,
}: PayrollEditItemDialogProps) {
  const [overtime, setOvertime] = useState("0");
  const [manualWageReduction, setManualWageReduction] = useState("0");
  const [note, setNote] = useState("");

  const penaltyAmt = D((item as (PayrollRunItemRow & PayrollPenaltyProjection) | null)?.penaltyDeduction ?? 0);
  const leaveAmt = D(item?.leaveDeduction ?? 0);
  const suspensionAmt = D(item?.suspensionDeduction ?? 0);
  const statutoryAmt = D(item?.socialSecurityEmployee ?? 0).plus(D(item?.incomeTax ?? 0));
  const advanceAmt = D(item?.advanceDeduction ?? 0);
  const fixedAutoDeductions = round2(leaveAmt.plus(suspensionAmt).plus(penaltyAmt).plus(statutoryAmt).plus(advanceAmt));

  const itemId = item?.id ?? null;
  const [lastId, setLastId] = useState<number | null>(null);
  if (item && itemId !== lastId) {
    setLastId(Number(itemId));
    setOvertime(round2(D(item.overtime)).toFixed(2));
    const rawManual = round2(D(item.wageReduction ?? 0).minus(leaveAmt).minus(suspensionAmt).minus(penaltyAmt));
    setManualWageReduction((rawManual.gt(0) ? rawManual : D(0)).toFixed(2));
    setNote(item.note ?? "");
  }

  const otValid = !/[.,-]$/.test(overtime.trim()) && moneyInput(overtime).gte(0);
  const dedValid = !/[.,-]$/.test(manualWageReduction.trim()) && moneyInput(manualWageReduction).gte(0);
  const itemGrossEarned = item
    ? Number(item.snapshotVersion ?? 2) >= 3
      ? D(item.gross).plus(D(item.spotBonus ?? 0)).plus(D(item.leaveEncashment ?? 0))
      : D(item.gross)
    : D(0);
  const rawNewNet = item
    ? round2(itemGrossEarned.plus(moneyInput(overtime)).plus(D(item.commission || 0)).minus(fixedAutoDeductions).minus(moneyInput(manualWageReduction)))
    : D(0);
  const newNet = item ? (rawNewNet.gt(0) ? rawNewNet : D(0)).toFixed(2) : "0";

  return (
    <Dialog open={!!item} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>تعديل بند — {item?.employeeName}</DialogTitle>
        </DialogHeader>
        {item && (
          <div className="space-y-3 py-1">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">الإجمالي قبل الاستقطاع</span>
              <span className="tabular-nums font-medium" dir="ltr">
                {iqd(itemGrossEarned.toFixed(2))}
              </span>
            </div>
            {D(item.commission || 0).gt(0) && (
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">عمولة المبيعات (قراءة فقط)</span>
                <span
                  className="tabular-nums font-medium text-money-positive"
                  dir="ltr"
                >
                  +{iqd(item.commission)}
                </span>
              </div>
            )}
            <div>
              <Label htmlFor="edit-ot">العمل الإضافي (د.ع)</Label>
              <Input
                id="edit-ot"
                inputMode="decimal"
                value={overtime}
                onChange={(ev) => setOvertime(ev.target.value)}
                dir="ltr"
                className="tabular-nums"
              />
            </div>
            <div>
              <Label htmlFor="edit-ded">استقطاع أجر يدوي إضافي (د.ع)</Label>
              <Input
                id="edit-ded"
                inputMode="decimal"
                value={manualWageReduction}
                onChange={(ev) => setManualWageReduction(ev.target.value)}
                dir="ltr"
                className="tabular-nums"
              />
              {fixedAutoDeductions.gt(0) && (
                <p className="text-xs text-muted-foreground mt-1">
                  استقطاعات تلقائية محفوظة منفصلة (سلف/عقوبات/إجازات/ضمان):{" "}
                  {iqd(fixedAutoDeductions.toFixed(2))} د.ع — يُعاد احتساب الشلال تلقائياً.
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="edit-note">ملاحظة (اختياري)</Label>
              <Input
                id="edit-note"
                value={note}
                onChange={(ev) => setNote(ev.target.value)}
                maxLength={255}
              />
            </div>
            <div className="flex justify-between items-center pt-2 border-t">
              <span className="font-bold text-sm">الصافي التقديري بعد التعديل</span>
              <span className="text-lg font-bold tabular-nums" dir="ltr">
                {iqd(newNet)}
              </span>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            onClick={() =>
              onSave(
                round2(moneyInput(overtime)).toFixed(2),
                round2(moneyInput(manualWageReduction)).toFixed(2),
                note,
              )
            }
            disabled={saving || !otValid || !dedValid}
          >
            {saving ? ACTION_LABELS.saving : "حفظ"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface PayrollSlipPreviewDialogProps {
  slip: PayrollRunItemRow | null;
  period: string | null | undefined;
  onClose: () => void;
  onPrint: () => void;
}

export function PayrollSlipPreviewDialog({
  slip,
  period,
  onClose,
  onPrint,
}: PayrollSlipPreviewDialogProps) {
  const dto: PayslipDto | null = slip
    ? (slip as { payslip?: PayslipDto }).payslip ??
      normalizeToPayslipDto({
        employee: {
          id: Number(slip.employeeId),
          firstName: slip.employeeName,
          position: slip.position,
          department: slip.department,
        },
        item: {
          id: Number(slip.id),
          runId: Number(slip.runId),
          period: period ?? "",
          runStatus: "approved",
          revisionNo: Number(slip.revisionNo),
          payType: slip.payType,
          hours: slip.hours,
          gross: slip.gross,
          allowances: slip.allowances,
          overtime: slip.overtime,
          commission: slip.commission,
          deductions: slip.deductions,
          advanceDeduction: slip.advanceDeduction,
          penaltyDeduction: (slip as PayrollPenaltyProjection).penaltyDeduction,
          penaltyLines: (slip as PayrollPenaltyProjection).penaltyLines,
          socialSecurityEmployee: slip.socialSecurityEmployee,
          incomeTax: slip.incomeTax,
          net: slip.net,
          note: slip.note,
        },
      })
    : null;

  return (
    <Dialog open={!!slip} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>ورقة دفع راتب الموظف — {dto?.period ?? period}</DialogTitle>
        </DialogHeader>
        {dto && <PayslipDocument dto={dto} />}
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            إغلاق
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!!slip?.isReversed || !dto}
            onClick={() => {
              if (!dto) return;
              void printPayslipThermal(dto)
                .then((res) => {
                  if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                })
                .catch((err) => notify.err(err));
            }}
            title="طباعة إيصال راتب حراري 80مم"
          >
            <Printer aria-hidden className="size-4" /> إيصال 80مم
          </Button>
          <Button
            type="button"
            onClick={onPrint}
            disabled={!!slip?.isReversed}
            title="طباعة وتحميل كشف الراتب الفردي بصيغة A4 / PDF"
          >
            <Printer aria-hidden className="size-4" /> طباعة A4
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
