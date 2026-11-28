import { useEffect, useMemo, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// موجة D6 (٢/٩/٢٦): قاموسا وسيلة المتابعة ونتيجتها نُقلا إلى `@shared/customerFollowUp`.
// السبب ليس الترتيب: نصُّ الملاحظة المحفوظ يُركَّب منهما، فهما عقدُ قراءةٍ لكلّ من سيصنّف
// نتائج المتابعة لاحقاً — وقاموسٌ داخل مكوّنٍ يدعو القارئ الثاني لاختراع تصنيفٍ موازٍ.
import {
  CUSTOMER_FOLLOW_UP_KINDS,
  CUSTOMER_FOLLOW_UP_KIND_LABEL,
  CUSTOMER_FOLLOW_UP_OUTCOMES,
  CUSTOMER_FOLLOW_UP_OUTCOME_LABEL,
  type CustomerFollowUpKind,
  type CustomerFollowUpOutcome,
} from "@shared/customerFollowUp";

export interface FollowUpValue {
  note: string;
  followUpDate: string | null;
  kind?: CustomerFollowUpKind;
  outcome?: CustomerFollowUpOutcome;
}

export function CustomerFollowUpDialog({
  open,
  onOpenChange,
  customerName,
  defaultAmount,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerName: string;
  defaultAmount?: string | null;
  submitting?: boolean;
  onSubmit: (value: FollowUpValue) => void;
}) {
  const [kind, setKind] = useState<CustomerFollowUpKind>("CALL");
  const [outcome, setOutcome] = useState<CustomerFollowUpOutcome>("REACHED");
  const [amount, setAmount] = useState(defaultAmount ?? "");
  const [date, setDate] = useState("");
  const [details, setDetails] = useState("");

  useEffect(() => {
    if (!open) return;
    setAmount(defaultAmount ?? "");
    setKind("CALL");
    setOutcome("REACHED");
    setDate("");
    setDetails("");
  }, [open, defaultAmount]);

  const note = useMemo(() => {
    const parts = [
      `نوع المتابعة: ${CUSTOMER_FOLLOW_UP_KIND_LABEL[kind]}`,
      `النتيجة: ${CUSTOMER_FOLLOW_UP_OUTCOME_LABEL[outcome]}`,
      amount.trim() ? `المبلغ: ${amount.trim()} د.ع` : "",
      details.trim() ? `التفاصيل: ${details.trim()}` : "",
    ].filter(Boolean);
    return parts.join(" — ");
  }, [kind, outcome, amount, details]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>تسجيل متابعة — {customerName}</DialogTitle>
          <DialogDescription>
            تُحفظ النتيجة في سجل العميل.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="follow-kind">نوع المتابعة</Label>
            <AppSelect
              id="follow-kind"
              value={kind}
              onValueChange={(val) => {
                const nextKind = val as CustomerFollowUpKind;
                setKind(nextKind);
                if (nextKind === "PROMISE") setOutcome("PROMISED");
              }}
            >
              {CUSTOMER_FOLLOW_UP_KINDS.map((value) => (
                <option key={value} value={value}>
                  {CUSTOMER_FOLLOW_UP_KIND_LABEL[value]}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="follow-outcome">النتيجة</Label>
            <AppSelect
              id="follow-outcome"
              value={outcome}
              onValueChange={(val) => setOutcome(val as CustomerFollowUpOutcome)}
            >
              {CUSTOMER_FOLLOW_UP_OUTCOMES.map((value) => (
                <option key={value} value={value}>
                  {CUSTOMER_FOLLOW_UP_OUTCOME_LABEL[value]}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="follow-amount">المبلغ المرتبط</Label>
            <MoneyInput id="follow-amount" value={amount} onChange={setAmount} ariaLabel="مبلغ المتابعة" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="follow-date">تاريخ المتابعة/الوعد</Label>
            <Input id="follow-date" type="date" dir="ltr" value={date} onChange={(e) => setDate(e.target.value)} />
            {(kind === "PROMISE" || outcome === "PROMISED") && !date && (
              <p className="text-[11px] text-destructive">حدد تاريخ وعد الدفع لتحديث حالة التحصيل والتذكيرات.</p>
            )}
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="follow-details">تفاصيل</Label>
            <Textarea id="follow-details" rows={3} maxLength={1200} value={details} onChange={(e) => setDetails(e.target.value)} placeholder="ما الذي تم الاتفاق عليه؟" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>إلغاء</Button>
          <Button
            onClick={() => onSubmit({ note, followUpDate: date || null, kind, outcome })}
            disabled={submitting || !note || ((kind === "PROMISE" || outcome === "PROMISED") && !date)}
          >
            {submitting ? ACTION_LABELS.saving : "حفظ المتابعة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
