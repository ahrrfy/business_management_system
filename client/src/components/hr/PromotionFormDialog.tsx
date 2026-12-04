import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  WagePackageFields,
  wageValueFromEmployee,
  type WagePackageValue,
} from "@/components/form/WagePackageFields";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { baghdadTodayYmd } from "@shared/hr";
import { Wallet } from "lucide-react";

type ActiveEmployeeOption = RouterOutputs["employees"]["list"]["rows"][number];

export interface PromotionFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeEmps: readonly ActiveEmployeeOption[];
  defaultEmployeeId?: number | null;
}

export function PromotionFormDialog({
  open,
  onOpenChange,
  activeEmps,
  defaultEmployeeId = null,
}: PromotionFormDialogProps) {
  const utils = trpc.useUtils();
  const [pEmp, setPEmp] = useState(() =>
    defaultEmployeeId != null ? String(defaultEmployeeId) : "",
  );
  const [pToTitle, setPToTitle] = useState("");
  const [pToSalary, setPToSalary] = useState("");
  const [pDate, setPDate] = useState(() => baghdadTodayYmd());
  const [pReason, setPReason] = useState("");
  const [pWageOn, setPWageOn] = useState(false);
  const [pWage, setPWage] = useState<WagePackageValue>(() =>
    wageValueFromEmployee(null),
  );

  useEffect(() => {
    if (!open || defaultEmployeeId == null) return;
    const nextId = String(defaultEmployeeId);
    setPEmp(nextId);
    setPWage(
      wageValueFromEmployee(
        activeEmps.find((emp) => String(emp.id) === nextId) ?? null,
      ),
    );
  }, [open, defaultEmployeeId, activeEmps]);

  const selectedEmp = useMemo(
    () => activeEmps.find((emp) => String(emp.id) === pEmp),
    [activeEmps, pEmp],
  );

  const resetPromo = () => {
    setPEmp(defaultEmployeeId != null ? String(defaultEmployeeId) : "");
    setPToTitle("");
    setPToSalary("");
    setPDate(baghdadTodayYmd());
    setPReason("");
    setPWageOn(false);
    setPWage(wageValueFromEmployee(null));
  };

  const createPromo = trpc.promotions.createPromotion.useMutation({
    onSuccess: async () => {
      notify.ok("سُجّلت الترقية (قيد الاعتماد)");
      onOpenChange(false);
      resetPromo();
      await utils.promotions.listPromotions.invalidate();
    },
    onError: (err) => notify.err(err),
  });

  const submitPromo = () => {
    if (!pEmp) return notify.warn("اختر الموظف");
    if (!pToTitle.trim() && !pWageOn && !pToSalary.trim()) {
      return notify.warn("حدّد مسمّى جديداً أو فعّل «تغيير حزمة الأجر»");
    }
    if (pWageOn && pWage.payType === "monthly" && !pWage.salary.trim()) {
      return notify.warn("الراتب الأساس مطلوب لذوي الراتب الشهري");
    }
    createPromo.mutate({
      employeeId: Number(pEmp),
      toTitle: pToTitle.trim() || undefined,
      toSalary: pWageOn ? undefined : pToSalary.trim() || undefined,
      effectiveDate: pDate,
      reason: pReason.trim() || undefined,
      wage: pWageOn
        ? {
            payType: pWage.payType,
            salary: pWage.payType === "monthly" ? pWage.salary.trim() || null : null,
            allowances: pWage.allowances.trim() || "0",
            attendanceExempt: pWage.payType === "monthly" && pWage.attendanceExempt,
            dayRates: pWage.payType === "hourly" ? pWage.dayRates : undefined,
            workSchedule: pWage.schedule,
          }
        : undefined,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);
        if (!nextOpen) resetPromo();
      }}
    >
      <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>ترقية / تغيير أجر</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="p-emp">الموظف</Label>
            <AppSelect
              id="p-emp"
              className="h-9"
              value={pEmp}
              onValueChange={(next) => {
                setPEmp(next);
                setPWage(
                  wageValueFromEmployee(
                    activeEmps.find((emp) => String(emp.id) === next) ?? null,
                  ),
                );
              }}
            >
              <option value="">— اختر موظفاً —</option>
              {activeEmps.map((emp) => (
                <option key={emp.id} value={String(emp.id)}>
                  {emp.fullName}
                  {emp.position ? ` — ${emp.position}` : ""}
                </option>
              ))}
            </AppSelect>
            {selectedEmp && (
              <div className="text-xs text-muted-foreground" dir="ltr">
                المسمّى الحالي: <span dir="rtl">{selectedEmp.position ?? "—"}</span> · الراتب الحالي:{" "}
                <span className="tabular-nums">{iqd(selectedEmp.salary)}</span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="p-title">المسمّى الجديد</Label>
              <Input
                id="p-title"
                value={pToTitle}
                onChange={(ev) => setPToTitle(ev.target.value)}
                placeholder="اتركه فارغاً ليبقى كما هو"
              />
            </div>
            {!pWageOn && (
              <div className="space-y-1">
                <Label htmlFor="p-salary">الراتب الجديد (د.ع)</Label>
                <MoneyInput
                  id="p-salary"
                  value={pToSalary}
                  onChange={setPToSalary}
                  decimals={0}
                  placeholder="1,100,000"
                />
              </div>
            )}
          </div>

          <div className="rounded-md border p-3 space-y-3">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="size-4 mt-0.5"
                checked={pWageOn}
                disabled={!pEmp}
                onChange={(ev) => setPWageOn(ev.target.checked)}
              />
              <span>
                <span className="font-medium flex items-center gap-1">
                  <Wallet aria-hidden className="size-4" /> تغيير حزمة الأجر
                </span>
                <span className="block text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  الراتب والبدلات وجدول الدوام وأسعار ساعات الأيام والإعفاء من الحضور — كلُّها تُغيَّر من هنا
                  فقط (باعتماد مديرٍ آخر)، لأنها تحدّد المبلغ المدفوع فعلياً لا الراتب وحده.
                  {!pEmp && (
                    <span className="block mt-0.5">
                      اختر الموظف أولاً لتُملأ حزمته الحالية.
                    </span>
                  )}
                </span>
              </span>
            </label>
            {pWageOn && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t pt-3">
                <div className="space-y-1">
                  <Label htmlFor="p-paytype">طريقة الأجر</Label>
                  <AppSelect
                    id="p-paytype"
                    className="h-9"
                    value={pWage.payType}
                    onValueChange={(next) =>
                      setPWage((curr) => ({
                        ...curr,
                        payType: next as "monthly" | "hourly",
                      }))
                    }
                  >
                    <option value="monthly">راتب شهري</option>
                    <option value="hourly">بالساعة</option>
                  </AppSelect>
                </div>
                <div className="hidden md:block" aria-hidden />
                <div className="hidden md:block" aria-hidden />
                <WagePackageFields
                  value={pWage}
                  onChange={(patch) => setPWage((curr) => ({ ...curr, ...patch }))}
                />
              </div>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor="p-date">تاريخ النفاذ</Label>
            <Input
              id="p-date"
              type="date"
              dir="ltr"
              value={pDate}
              onChange={(ev) => setPDate(ev.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="p-reason">سبب الترقية / التغيير</Label>
            <Textarea
              id="p-reason"
              rows={2}
              value={pReason}
              onChange={(ev) => setPReason(ev.target.value)}
              placeholder="أداء متميز، إكمال فترة تدريب، تعديل جدول دوام…"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            إلغاء
          </Button>
          <Button disabled={createPromo.isPending} onClick={submitPromo}>
            {createPromo.isPending ? ACTION_LABELS.saving : "حفظ الترقية"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
