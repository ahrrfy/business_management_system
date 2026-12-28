import { useEffect, useState } from "react";
import { baghdadTodayYmd } from "@shared/hr";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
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
import { notify } from "@/lib/notify";

export interface TerminationReverseTarget {
  id: number;
  employeeName: string;
  branchId: number | null;
  settlementAmount: string;
  mode: "payment" | "recognition" | "reissue";
}

export interface TerminationReversalDialogProps {
  target: TerminationReverseTarget | null;
  isOwner: boolean;
  isPending: boolean;
  onClose: () => void;
  onSubmitPaymentReturn: (input: {
    id: number;
    reason: string;
    paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET";
    cashBucket: "TREASURY" | "DRAWER" | null;
    shiftId: number | null;
    cardLastFour?: string;
    referenceNumber?: string;
    reversalDate: string;
  }) => void;
  onSubmitRecognitionReversal: (input: { id: number; reason: string }) => void;
  onSubmitReissue: (input: {
    id: number;
    reason: string;
    paymentMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET";
    cashBucket?: "TREASURY" | "DRAWER" | null;
    shiftId?: number | null;
    cardLastFour?: string;
    referenceNumber?: string;
  }) => void;
}

export function TerminationReversalDialog({
  target,
  isOwner,
  isPending,
  onClose,
  onSubmitPaymentReturn,
  onSubmitRecognitionReversal,
  onSubmitReissue,
}: TerminationReversalDialogProps) {
  const [reason, setReason] = useState("");
  const [reversalDate, setReversalDate] = useState(() => baghdadTodayYmd());
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );

  useEffect(() => {
    if (target) {
      setReason("");
      setReversalDate(baghdadTodayYmd());
      setRail(createInitialEmployeePaymentRailValue(isOwner));
    }
  }, [target, isOwner]);

  const handleSubmit = () => {
    if (!target || reason.trim().length < 5) {
      return notify.warn("اكتب سبباً واضحاً للعكس (خمسة أحرف على الأقل).");
    }
    if (target.mode === "payment") {
      if (!isEmployeePaymentRailValid(rail)) {
        return notify.warn(
          rail.paymentMethod === "CASH"
            ? "حدّد مصدر النقد (خزينة الفرع أو وردية مفتوحة صالحة)."
            : rail.paymentMethod === "CARD"
              ? "أدخل آخر 4 أرقام للبطاقة أو مرجع العملية."
              : "مرجع إعادة المبلغ إلزامي للطريقة غير النقدية.",
        );
      }
      onSubmitPaymentReturn({
        id: target.id,
        reason: reason.trim(),
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
        shiftId:
          rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
            ? rail.shiftId
            : null,
        cardLastFour:
          rail.paymentMethod === "CARD" && rail.cardLastFour.trim()
            ? rail.cardLastFour.trim()
            : undefined,
        referenceNumber: rail.referenceNumber.trim() || undefined,
        reversalDate,
      });
    } else if (target.mode === "recognition") {
      onSubmitRecognitionReversal({ id: target.id, reason: reason.trim() });
    } else {
      if (!isEmployeePaymentRailValid(rail)) {
        return notify.warn(
          rail.paymentMethod === "CASH"
            ? "حدّد مصدر الصرف البديل (خزينة الفرع أو وردية مفتوحة صالحة)."
            : rail.paymentMethod === "CARD"
              ? "أدخل آخر 4 أرقام للبطاقة أو مرجع العملية."
              : "مرجع الصرف إلزامي للطريقة غير النقدية.",
        );
      }
      onSubmitReissue({
        id: target.id,
        reason: reason.trim(),
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
        shiftId:
          rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
            ? rail.shiftId
            : null,
        cardLastFour:
          rail.paymentMethod === "CARD" && rail.cardLastFour.trim()
            ? rail.cardLastFour.trim()
            : undefined,
        referenceNumber: rail.referenceNumber.trim() || undefined,
      });
    }
  };

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {target?.mode === "payment"
              ? "عكس صرف تسوية نهاية الخدمة"
              : target?.mode === "reissue"
                ? "إعادة إصدار طلب صرف التسوية"
                : "عكس إثبات استحقاق نهاية الخدمة"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs leading-5">
            {target?.mode === "payment"
              ? `ستُسجّل إعادة المبلغ من «${target.employeeName}» بإيصال قبض وقيد مستقل، ويُعاد فتح الالتزام قبل السماح بعكس الاستحقاق.`
              : target?.mode === "reissue"
                ? `سيُنشأ سند صرف جديد للالتزام المفتوح الخاص بـ«${target.employeeName}». لا يُعاد إثبات الاستحقاق، وسيعتمده المالك تلقائياً.`
                : `سيُعكس قيد الاستحقاق الخاص بـ«${target?.employeeName ?? "الموظف"}» بقيد مستقل مع إبقاء سجل إنهاء الخدمة؛ لا يُعاد تفعيل حساب الموظف تلقائياً.`}
          </div>
          {target?.mode === "payment" && (
            <div className="space-y-3">
              <EmployeePaymentRailFields
                idPrefix="termination-reversal"
                direction="IN"
                branchId={target.branchId}
                amount={target.settlementAmount}
                isOwner={isOwner}
                value={rail}
                onChange={setRail}
                disabled={isPending}
              />
              <div className="space-y-1">
                <Label htmlFor="termination-reversal-date">تاريخ إعادة المبلغ</Label>
                <Input
                  id="termination-reversal-date"
                  type="date"
                  dir="ltr"
                  value={reversalDate}
                  onChange={(event) => setReversalDate(event.target.value)}
                />
              </div>
            </div>
          )}
          {target?.mode === "reissue" && (
            <EmployeePaymentRailFields
              idPrefix="termination-reissue"
              direction="OUT"
              branchId={target.branchId}
              amount={target.settlementAmount}
              isOwner={isOwner}
              value={rail}
              onChange={setRail}
              disabled={isPending}
            />
          )}
          <div className="space-y-1">
            <Label htmlFor="termination-reversal-reason">سبب العكس الموثق</Label>
            <Textarea
              id="termination-reversal-reason"
              rows={3}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="سبب واضح يظهر في الأثر التدقيقي"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            variant={target?.mode === "reissue" ? "default" : "destructive"}
            disabled={isPending}
            onClick={handleSubmit}
          >
            {isPending
              ? "جارٍ التسجيل…"
              : target?.mode === "reissue"
                ? "إصدار طلب جديد"
                : "تسجيل العكس"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
