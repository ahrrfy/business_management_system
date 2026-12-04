import { useState } from "react";
import { Link } from "wouter";
import { newClientRequestId } from "@/lib/countQueue";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { baghdadTodayYmd } from "@shared/hr";
import { ArrowUpLeft } from "lucide-react";

type IssuablePenaltyType = "SALARY_DEDUCTION" | "SUSPENSION" | "WARNING" | "ATTENTION";

export function PenaltyIssueDialog({
  open,
  onOpenChange,
  employeeId,
  canCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  employeeId: number;
  branchId?: number | null;
  canCreate: boolean;
}) {
  const utils = trpc.useUtils();
  const legalQ = trpc.payroll.legalSettings.useQuery(undefined, {
    enabled: open,
  });
  const capEnforced = Boolean(legalQ.data?.enforceTenPercentPenaltyCap);

  const [penaltyType, setPenaltyType] = useState<IssuablePenaltyType>("SALARY_DEDUCTION");
  const [decisionNumber, setDecisionNumber] = useState("");
  const [decisionDate, setDecisionDate] = useState(() => baghdadTodayYmd());
  const [deductionDays, setDeductionDays] = useState("1");
  const [deductionAmount, setDeductionAmount] = useState("0");
  const [suspensionFrom, setSuspensionFrom] = useState(() => baghdadTodayYmd());
  const [suspensionTo, setSuspensionTo] = useState(() => baghdadTodayYmd());
  const [reason, setReason] = useState("");
  const [requestId, setRequestId] = useState(() => newClientRequestId());

  const resetForm = () => {
    setDecisionNumber("");
    setDeductionDays("1");
    setDeductionAmount("0");
    setReason("");
    setRequestId(newClientRequestId());
  };

  const createMut = trpc.hrEnterprise.penalties.create.useMutation({
    onSuccess: async (res) => {
      notify.ok(`تم إصدار واعتماد القرار (${res.decisionNumber}) ومزامنة مسودة الراتب بنجاح`);
      resetForm();
      onOpenChange(false);
      await Promise.all([
        utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
        utils.payroll.list.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) {
      notify.err("يرجى إدخال سبب العقوبة والمخالفة بالتفصيل");
      return;
    }
    const days = Number(deductionDays) || 0;
    if (penaltyType === "SALARY_DEDUCTION" && capEnforced && days > 3) {
      notify.err("السقف القانوني المفعّل حالياً يحدّ أيام الاستقطاع بـ 3 أيام");
      return;
    }
    const cleanAmount = deductionAmount.trim();
    if (
      penaltyType === "SALARY_DEDUCTION" &&
      cleanAmount !== "" &&
      !/^\d+(\.\d{1,2})?$/.test(cleanAmount)
    ) {
      notify.err("أدخل مبلغ الاستقطاع بصيغة رقمية صحيحة");
      return;
    }
    if (penaltyType === "SUSPENSION") {
      if (!suspensionFrom || !suspensionTo || suspensionTo < suspensionFrom) {
        notify.err("حدد تاريخ بداية ونهاية صالحين لفترة الإيقاف بحيث لا يسبق الانتهاء البداية");
        return;
      }
    }
    createMut.mutate({
      employeeId,
      penaltyType,
      decisionNumber: decisionNumber.trim() || undefined,
      decisionDate,
      reason: reason.trim(),
      deductionDays: penaltyType === "SALARY_DEDUCTION" ? days : undefined,
      deductionAmount: penaltyType === "SALARY_DEDUCTION" && cleanAmount ? cleanAmount : undefined,
      suspensionFrom: penaltyType === "SUSPENSION" ? suspensionFrom : undefined,
      suspensionTo: penaltyType === "SUSPENSION" ? suspensionTo : undefined,
      autoApprove: true,
      clientRequestId: requestId,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!createMut.isPending) onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>إصدار واعتماد قرار انضباطي / جزاء</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-3 text-sm">
            <div className="space-y-1.5">
              <Label htmlFor="penalty-type">نوع القرار</Label>
              <AppSelect
                id="penalty-type"
                value={penaltyType}
                onValueChange={(v) => setPenaltyType(v as IssuablePenaltyType)}
              >
                <option value="SALARY_DEDUCTION">استقطاع مالي من راتب الشهر</option>
                <option value="SUSPENSION">إيقاف مؤقت عن العمل (بخصم أيام الإيقاف وحجب الدوام)</option>
                <option value="WARNING">إنذار رسمي أولي / نهائي</option>
                <option value="ATTENTION">لفت نظر خطي</option>
              </AppSelect>
            </div>

            <div className="rounded-md border border-border bg-muted/40 p-2.5 text-xs flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                لإنهاء الخدمة أو الفصل النهائي مع تسوية المستحقات وإخلاء الطرف:
              </span>
              <Link href={`/hr?tab=promotions&sub=terminations&employee=${employeeId}`}>
                <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs gap-1 shrink-0">
                  <span>مسار إنهاء الخدمة الرسمي</span>
                  <ArrowUpLeft className="size-3.5" aria-hidden />
                </Button>
              </Link>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="penalty-no">رقم القرار (اختياري)</Label>
                <Input
                  id="penalty-no"
                  placeholder="تلقائي: PEN-YYYYMM-XXXX"
                  value={decisionNumber}
                  onChange={(e) => setDecisionNumber(e.target.value)}
                  dir="ltr"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="penalty-date">تاريخ القرار</Label>
                <Input
                  id="penalty-date"
                  type="date"
                  value={decisionDate}
                  onChange={(e) => setDecisionDate(e.target.value)}
                  required
                />
              </div>
            </div>

            {penaltyType === "SALARY_DEDUCTION" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-2.5 rounded-md bg-muted border border-border">
                <div className="space-y-1.5">
                  <Label htmlFor="deduction-days">
                    {capEnforced
                      ? "أيام الاستقطاع (حد أقصى 3 أيام)"
                      : "أيام الاستقطاع (اختياري للاحتساب التلقائي)"}
                  </Label>
                  <Input
                    id="deduction-days"
                    type="number"
                    step="0.5"
                    min="0"
                    max={capEnforced ? "3" : "30"}
                    value={deductionDays}
                    onChange={(e) => setDeductionDays(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="deduction-amt">مبلغ مقطوع بديل (د.ع)</Label>
                  <MoneyInput
                    id="deduction-amt"
                    placeholder="0"
                    value={deductionAmount}
                    onChange={setDeductionAmount}
                    decimals={0}
                  />
                </div>
                <p className="sm:col-span-2 text-xs text-muted-foreground">
                  {capEnforced
                    ? "السقف القانوني مفعّل: يُسقَّف القرار بـ 3 أيام ويُحسم بحد 10% شهرياً."
                    : "يُحسم كامل مبلغ الجزاء ذرّياً في الشهر نفسه من الأجر المتاح بعد السلف."}
                </p>
              </div>
            )}

            {penaltyType === "SUSPENSION" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-2.5 rounded-md bg-muted border border-border">
                <div className="space-y-1.5">
                  <Label htmlFor="suspension-from">بداية الإيقاف</Label>
                  <Input
                    id="suspension-from"
                    type="date"
                    value={suspensionFrom}
                    onChange={(e) => setSuspensionFrom(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="suspension-to">نهاية الإيقاف</Label>
                  <Input
                    id="suspension-to"
                    type="date"
                    value={suspensionTo}
                    onChange={(e) => setSuspensionTo(e.target.value)}
                    required
                  />
                </div>
                <p className="sm:col-span-2 text-xs text-muted-foreground">
                  تُخصم أيام الدوام المجدولة ضمن فترة الإيقاف في المستوى 0 قبل الضمان والضريبة دون ازدواج مع
                  الإجازات، ويُحجب تسجيل الحضور وفتح الوردية خلال الفترة.
                </p>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="penalty-reason">السبب والمخالفة المرتكبة بالتفصيل</Label>
              <Textarea
                id="penalty-reason"
                placeholder="وصف المخالفة الانضباطية أو التقصير المثبت"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                required
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={createMut.isPending}
              onClick={() => onOpenChange(false)}
            >
              إلغاء
            </Button>
            <Button type="submit" disabled={!canCreate || createMut.isPending}>
              {createMut.isPending ? ACTION_LABELS.saving : "إصدار واعتماد القرار"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
