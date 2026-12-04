import { useEffect, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  baghdadTodayYmd,
  CASH_BUCKET_LABELS,
  TERMINATION_TYPES,
  type LoanCashBucket,
} from "@shared/hr";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { TerminationBreakdownFields } from "@/components/hr/TerminationBreakdownFields";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import {
  EMPTY_TERMINATION_SETTLEMENT,
  terminationSettlementTotal,
  validateTerminationSettlement,
  type ExcessDebtHandlingMode,
  type TerminationSettlementBreakdown,
} from "@/lib/terminationSettlement";
import { trpc } from "@/lib/trpc";

export interface RetroactiveTerminationTarget {
  employeeId: number;
  employeeName: string;
  branchId: number | null;
  existingTerminationId?: number | null;
  existingLastDay?: string | null;
  existingType?: string | null;
  existingSettlement?: string | null;
  conflictingRuns?: Array<{
    runId: number;
    itemId: number;
    period: string;
    status: "approved" | "paid";
    net: string;
  }>;
}

export function RetroactiveTerminationDialog({
  open,
  target,
  onClose,
  onSuccess,
}: {
  open: boolean;
  target: RetroactiveTerminationTarget | null;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
}) {
  const [payrollReversalMode, setPayrollReversalMode] = useState<
    "CASH_RETURNED" | "CONVERT_TO_RECEIVABLE"
  >("CONVERT_TO_RECEIVABLE");
  const [cashBucket, setCashBucket] = useState<LoanCashBucket>("TREASURY");
  const [shiftId, setShiftId] = useState("");
  const [returnedAt, setReturnedAt] = useState(() => baghdadTodayYmd());
  const [reason, setReason] = useState("");
  const [termType, setTermType] = useState<string>(TERMINATION_TYPES[0]);
  const [lastDay, setLastDay] = useState(() => baghdadTodayYmd());
  const [breakdown, setBreakdown] = useState<TerminationSettlementBreakdown>(
    EMPTY_TERMINATION_SETTLEMENT,
  );
  const [payoutRail, setPayoutRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(true),
  );
  const [excessDebtHandling, setExcessDebtHandling] = useState<
    ExcessDebtHandlingMode | ""
  >("");
  const [excessDebtWaiverReason, setExcessDebtWaiverReason] = useState("");
  const [evidenceNote, setEvidenceNote] = useState("");
  const [zeroAttested, setZeroAttested] = useState(false);
  const [wageDivergenceReason, setWageDivergenceReason] = useState("");
  const reqIdRef = useRef(newClientRequestId());

  const isExisting = Boolean(target?.existingTerminationId);
  const branchId = target?.branchId != null ? Number(target.branchId) : null;
  const needsDrawerShift =
    open &&
    payrollReversalMode === "CASH_RETURNED" &&
    cashBucket === "DRAWER" &&
    branchId != null &&
    branchId > 0;

  const openShiftsQ = trpc.treasury.getOpenShifts.useQuery(
    { branchId: branchId != null && branchId > 0 ? branchId : -1 },
    { enabled: needsDrawerShift },
  );

  useEffect(() => {
    if (open) {
      setPayrollReversalMode("CONVERT_TO_RECEIVABLE");
      setCashBucket("TREASURY");
      setShiftId("");
      setReturnedAt(baghdadTodayYmd());
      setReason("");
      setTermType(TERMINATION_TYPES[0]);
      setLastDay(target?.existingLastDay ?? baghdadTodayYmd());
      setBreakdown(EMPTY_TERMINATION_SETTLEMENT);
      setPayoutRail(createInitialEmployeePaymentRailValue(true));
      setExcessDebtHandling("");
      setExcessDebtWaiverReason("");
      setEvidenceNote("");
      setZeroAttested(false);
      setWageDivergenceReason("");
      reqIdRef.current = newClientRequestId();
    }
  }, [open, target?.employeeId, target?.existingTerminationId, target?.existingLastDay]);

  const remediateMut =
    trpc.hrRemediation.remediateRetroactiveTermination.useMutation({
      onSuccess: async (res) => {
        reqIdRef.current = newClientRequestId();
        notify.ok(
          `اكتملت المعالجة التصحيحية لإنهاء الخدمة (آخر يوم ${res.lastDay}) وعُكست ${res.reversedItems.length} بنود رواتب متداخلة`,
        );
        onClose();
        await onSuccess();
      },
      onError: (err) => notify.err(err),
    });

  const totalSettlement = terminationSettlementTotal(breakdown);
  const positiveSettlement = D(totalSettlement).gt(0);
  const breakdownValidationError = isExisting
    ? null
    : validateTerminationSettlement(breakdown);
  const canSubmit =
    Boolean(target) &&
    reason.trim().length >= 5 &&
    (isExisting ||
      (Boolean(lastDay) &&
        !breakdownValidationError &&
        (!positiveSettlement || isEmployeePaymentRailValid(payoutRail)) &&
        (excessDebtHandling !== "WRITE_OFF_WITH_WAIVER" ||
          excessDebtWaiverReason.trim().length >= 5) &&
        zeroAttested &&
        evidenceNote.trim().length >= 10)) &&
    !(needsDrawerShift && (!shiftId || Number(shiftId) <= 0)) &&
    !remediateMut.isPending;

  return (
    <Dialog open={open && !!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            إنهاء الخدمة بأثر رجعي وعكس الرواتب المتداخلة
            {target ? ` — ${target.employeeName}` : ""}
          </DialogTitle>
        </DialogHeader>
        {target && (
          <div className="space-y-3 py-2 text-sm">
            {isExisting ? (
              <div className="rounded border bg-muted/40 p-2.5 text-xs space-y-1">
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">طلب الإنهاء المعلق:</span>
                  <span dir="ltr" className="tabular-nums font-medium">
                    #{target.existingTerminationId} · {target.existingType}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">آخر يوم عمل:</span>
                  <span dir="ltr" className="tabular-nums">{target.existingLastDay}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">صافي التسوية:</span>
                  <strong dir="ltr" className="tabular-nums">{iqd(target.existingSettlement)} د.ع</strong>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded border p-3 bg-muted/20">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="rt-type">نوع الإنهاء</Label>
                    <AppSelect id="rt-type" value={termType} onValueChange={setTermType} className="w-full">
                      {TERMINATION_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                    </AppSelect>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="rt-last-day">آخر يوم عمل فعلي</Label>
                    <Input id="rt-last-day" type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
                  </div>
                </div>
                <TerminationBreakdownFields
                  idPrefix="rt"
                  open={open}
                  employeeId={target.employeeId}
                  isOwner={true}
                  value={breakdown}
                  onChange={setBreakdown}
                  excessDebtHandling={excessDebtHandling}
                  onExcessDebtHandlingChange={setExcessDebtHandling}
                  excessDebtWaiverReason={excessDebtWaiverReason}
                  onExcessDebtWaiverReasonChange={setExcessDebtWaiverReason}
                />
                {positiveSettlement && (
                  <div className="rounded-md border bg-background p-3">
                    <EmployeePaymentRailFields
                      idPrefix="rt-payout"
                      direction="OUT"
                      branchId={branchId}
                      amount={totalSettlement}
                      isOwner={true}
                      value={payoutRail}
                      onChange={setPayoutRail}
                      disabled={remediateMut.isPending}
                    />
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="rt-evidence">مرجع المراجعة البشرية للتسوية (10 أحرف فأكثر)</Label>
                  <Input id="rt-evidence" value={evidenceNote} onChange={(e) => setEvidenceNote(e.target.value)} placeholder="توثيق المراجعة البشرية لمستحقات نهاية الخدمة..." />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rt-div-reason">سبب اختلاف الأجر (إن وُجد)</Label>
                  <Input id="rt-div-reason" value={wageDivergenceReason} onChange={(e) => setWageDivergenceReason(e.target.value)} placeholder="اختياري — يُطلب فقط عند وجود تباين مع سجل الحضور" />
                </div>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <Checkbox checked={zeroAttested} onCheckedChange={(c) => setZeroAttested(Boolean(c))} />
                  <span>أقر بأن جميع القيم المدخلة، بما فيها الأصفار، مراجعة ومقصودة</span>
                </label>
              </div>
            )}

            {target.conflictingRuns && target.conflictingRuns.length > 0 && (
              <div className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs space-y-1">
                <div className="font-medium">
                  بنود الرواتب المتداخلة التي ستُعكس ذرياً ({target.conflictingRuns.length}):
                </div>
                <ul className="list-disc pr-5 space-y-0.5">
                  {target.conflictingRuns.map((c) => (
                    <li key={c.itemId}>
                      شهر {c.period} (بند #{c.itemId}) — صافي{" "}
                      <span dir="ltr" className="tabular-nums">{iqd(c.net)} د.ع</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="rt-rev-mode">معالجة الرواتب المدفوعة المتداخلة</Label>
              <AppSelect id="rt-rev-mode" value={payrollReversalMode} onValueChange={(v) => setPayrollReversalMode(v as typeof payrollReversalMode)} className="w-full">
                <option value="CONVERT_TO_RECEIVABLE">تحويل الرواتب المصروفة خطأً إلى ذمة على الموظف</option>
                <option value="CASH_RETURNED">استرداد النقد فعلياً إلى الخزينة أو الدرج</option>
              </AppSelect>
            </div>

            {payrollReversalMode === "CASH_RETURNED" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="rt-ret-date">تاريخ إرجاع النقد</Label>
                  <Input id="rt-ret-date" type="date" value={returnedAt} onChange={(e) => setReturnedAt(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="rt-bucket">وجهة استلام النقد</Label>
                  <AppSelect id="rt-bucket" value={cashBucket} onValueChange={(v) => { setCashBucket(v as LoanCashBucket); setShiftId(""); }} className="w-full">
                    <option value="TREASURY">{CASH_BUCKET_LABELS.TREASURY}</option>
                    <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
                  </AppSelect>
                </div>
              </div>
            )}

            {needsDrawerShift && (
              <div className="space-y-1.5">
                <Label htmlFor="rt-shift">الوردية المفتوحة</Label>
                <AppSelect id="rt-shift" value={shiftId} onValueChange={setShiftId} className="w-full">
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
              <Label htmlFor="rt-reason">سبب المعالجة بأثر رجعي (5 أحرف فأكثر)</Label>
              <Textarea id="rt-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="مثال: استكمال إنهاء خدمة الشهر السابق وعكس الراتب المصروف لاحقاً..." />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{ACTION_LABELS.cancel}</Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!canSubmit}
            onClick={async () => {
              if (!target) return;
              const ok = await confirm({
                variant: "danger",
                title: "تأكيد المعالجة التصحيحية لإنهاء الخدمة",
                description: `سيتم عكس الرواتب المتداخلة وإكمال إنهاء خدمة «${target.employeeName}» نهائياً داخل معاملة واحدة. اكتب «إنهاء الخدمة» للتأكيد.`,
                confirmText: "إنهاء الخدمة",
                requireText: "إنهاء الخدمة",
              });
              if (!ok) return;
              remediateMut.mutate({
                employeeId: target.employeeId,
                existingTerminationId: target.existingTerminationId ?? undefined,
                terminationInput: isExisting ? undefined : {
                  terminationType: termType,
                  lastDay,
                  reason: reason.trim(),
                  earnedGrossWages: breakdown.earnedGrossWages,
                  wageReductions: breakdown.wageReductions,
                  advanceRecovery: breakdown.advanceRecovery,
                  penaltyRecovery: breakdown.penaltyRecovery,
                  commissionClawbackRecovery: breakdown.commissionClawbackRecovery,
                  incomeTax: breakdown.incomeTax,
                  employeeSocialSecurity: breakdown.employeeSocialSecurity,
                  employerSocialSecurity: breakdown.employerSocialSecurity,
                  leaveCompensation: breakdown.leaveCompensation,
                  noticeCompensation: breakdown.noticeCompensation,
                  eosBenefit: breakdown.eosBenefit,
                  otherSettlement: breakdown.otherSettlement,
                  otherSettlementLabel: breakdown.otherSettlementLabel || undefined,
                  settlementEvidenceNote: evidenceNote.trim(),
                  zeroAmountsAttested: zeroAttested,
                  wageDivergenceReason: wageDivergenceReason.trim() || undefined,
                  paymentMethod: payoutRail.paymentMethod,
                  cashBucket: payoutRail.paymentMethod === "CASH" ? payoutRail.cashBucket : null,
                  shiftId: payoutRail.paymentMethod === "CASH" && payoutRail.cashBucket === "DRAWER" ? payoutRail.shiftId : null,
                  cardLastFour: payoutRail.paymentMethod === "CARD" && payoutRail.cardLastFour.trim() ? payoutRail.cardLastFour.trim() : undefined,
                  paymentReference: payoutRail.paymentMethod === "CARD"
                    ? (payoutRail.cardLastFour.trim() || payoutRail.referenceNumber.trim() || undefined)
                    : (payoutRail.referenceNumber.trim() || undefined),
                  excessDebtHandling: excessDebtHandling || undefined,
                  excessDebtWaiverReason: excessDebtHandling === "WRITE_OFF_WITH_WAIVER" ? excessDebtWaiverReason.trim() : undefined,
                },
                payrollReversalMode,
                reason: reason.trim(),
                returnedAt: payrollReversalMode === "CASH_RETURNED" ? returnedAt : undefined,
                cashBucket: payrollReversalMode === "CASH_RETURNED" ? cashBucket : undefined,
                shiftId: payrollReversalMode === "CASH_RETURNED" && cashBucket === "DRAWER" && shiftId ? Number(shiftId) : undefined,
                clientRequestId: reqIdRef.current,
              });
            }}
          >
            {remediateMut.isPending ? ACTION_LABELS.processing : "تنفيذ الإنهاء بأثر رجعي"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
