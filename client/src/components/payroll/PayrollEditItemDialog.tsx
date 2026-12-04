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
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { D, moneyInput, round2 } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import type { PayrollPenaltyProjection } from "@/lib/payrollPayslipBreakdown";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Printer } from "lucide-react";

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
  slipStatusLabel: string;
  slipReceiptMeta: string | null;
  onClose: () => void;
  onPrint: () => void;
}

export function PayrollSlipPreviewDialog({
  slip,
  period,
  slipStatusLabel,
  slipReceiptMeta,
  onClose,
  onPrint,
}: PayrollSlipPreviewDialogProps) {
  const penalty = slip as (PayrollRunItemRow & PayrollPenaltyProjection) | null;
  return (
    <Dialog open={!!slip} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>قسيمة راتب — {period}</DialogTitle>
        </DialogHeader>
        {slip && (
          <div>
            <div className="flex items-center gap-3 pb-3 border-b">
              <EmpAvatar
                name={slip.employeeName}
                color={slip.colorTag}
                photoUrl={slip.photoUrl}
                sizePx={44}
              />
              <div className="flex-1">
                <div className="font-bold">{slip.employeeName}</div>
                <div className="text-xs text-muted-foreground">
                  {[slip.position, slip.department].filter(Boolean).join(" · ") || "—"}
                </div>
              </div>
              <div className="text-xs text-muted-foreground" dir="ltr">
                #{slip.employeeId}
              </div>
            </div>
            <div className="py-3 space-y-2 text-sm">
              {slip.payType === "hourly" && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">ساعات العمل</span>
                  <span className="tabular-nums">{slip.hours ?? "0"} ساعة</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {slip.payType === "monthly" ? "الراتب الأساسي" : "أجر الساعات"}
                </span>
                <span className="tabular-nums" dir="ltr">
                  {iqd(
                    slip.payType === "monthly"
                      ? round2(D(slip.gross).minus(D(slip.allowances))).toFixed(2)
                      : slip.gross,
                  )}
                </span>
              </div>
              {slip.payType === "monthly" && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">البدلات</span>
                  <span className="tabular-nums" dir="ltr">
                    {iqd(slip.allowances)}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">العمل الإضافي</span>
                <span className="tabular-nums text-money-positive" dir="ltr">
                  +{iqd(slip.overtime)}
                </span>
              </div>
              {D(slip.commission).gt(0) && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    عمولة المبيعات (تشغيلة {period})
                  </span>
                  <span className="tabular-nums text-money-positive" dir="ltr">
                    +{iqd(slip.commission)}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">إجمالي الاستقطاعات</span>
                <span className="tabular-nums text-money-negative" dir="ltr">
                  −{iqd(slip.deductions)}
                </span>
              </div>
              {D(slip.advanceDeduction || 0).gt(0) && (
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground ps-3">منها استقطاع سلفة</span>
                  <span className="tabular-nums text-money-negative" dir="ltr">
                    −{iqd(slip.advanceDeduction)}
                  </span>
                </div>
              )}
              {D(penalty?.penaltyDeduction ?? 0).gt(0) && (
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground ps-3">منها عقوبات انضباطية</span>
                  <span className="tabular-nums text-money-negative" dir="ltr">
                    −{iqd(penalty!.penaltyDeduction!)}
                  </span>
                </div>
              )}
              {penalty?.penaltyDeduction != null &&
                penalty.penaltyLines?.map((line) => (
                  <div key={line.penaltyId} className="flex justify-between text-xs">
                    <span className="text-muted-foreground ps-6">
                      منها قرار {line.decisionNumber}
                    </span>
                    <span className="tabular-nums" dir="ltr">
                      {iqd(line.amount)}
                    </span>
                  </div>
                ))}
              {penalty?.penaltyDeduction == null && (
                <p className="text-xs text-muted-foreground">
                  تفصيل العقوبات لهذا المسير غير موثّق.
                </p>
              )}
              {D(slip.socialSecurityEmployee || 0).gt(0) && (
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground ps-3">
                    منها ضمان اجتماعي (حصّة الموظف)
                  </span>
                  <span className="tabular-nums text-money-negative" dir="ltr">
                    −{iqd(slip.socialSecurityEmployee)}
                  </span>
                </div>
              )}
              {D(slip.incomeTax || 0).gt(0) && (
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground ps-3">
                    منها ضريبة دخل مستقطعة
                  </span>
                  <span className="tabular-nums text-money-negative" dir="ltr">
                    −{iqd(slip.incomeTax)}
                  </span>
                </div>
              )}
              {slip.note && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">ملاحظة</span>
                  <span>{slip.note}</span>
                </div>
              )}
            </div>
            <div className="flex justify-between items-center py-3 border-t-2">
              <span className="font-bold">الصافي المستحق</span>
              <span
                className="text-xl font-bold text-money-positive tabular-nums"
                dir="ltr"
              >
                {iqd(slip.net)}
              </span>
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-xs">
              <span className="text-muted-foreground">حالة الصرف الفردي</span>
              <span className="font-medium">
                {slipStatusLabel}
                {slipReceiptMeta ? ` · ${slipReceiptMeta}` : ""}
              </span>
            </div>
            {(D(slip.socialSecurityEmployer || 0).gt(0) ||
              D(slip.endOfServiceAccrual || 0).gt(0)) && (
              <div className="pt-2 space-y-1.5 text-xs border-t">
                <div className="font-medium text-muted-foreground">
                  التزامات على الشركة (لا تُخصَم من الموظف)
                </div>
                {D(slip.socialSecurityEmployer || 0).gt(0) && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      ضمان اجتماعي — حصّة رب العمل
                    </span>
                    <span className="tabular-nums" dir="ltr">
                      {iqd(slip.socialSecurityEmployer)}
                    </span>
                  </div>
                )}
                {D(slip.endOfServiceAccrual || 0).gt(0) && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      استحقاق نهاية الخدمة (متراكم هذا الشهر)
                    </span>
                    <span className="tabular-nums" dir="ltr">
                      {iqd(slip.endOfServiceAccrual)}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إغلاق
          </Button>
          <Button
            onClick={onPrint}
            disabled={!!slip?.isReversed}
            title="طباعة وتحميل كشف الراتب الفردي بصيغة PDF"
          >
            <Printer className="size-4" /> طباعة كشف الراتب (PDF)
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
