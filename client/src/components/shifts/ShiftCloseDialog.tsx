import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { LoadingState } from "@/components/PageState";
import { AppSelect } from "@/components/ui/AppSelect";
import { CashCounter } from "@/components/CashCounter";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ShiftCashReconciliation } from "@/components/financial";
import { fmtDateTime } from "@/lib/date";
import { D, fmt as fmtMoney } from "@/lib/money";
import { Check } from "lucide-react";
import type { Decimal } from "decimal.js";
import {
  SHIFT_VARIANCE_CODES,
  SHIFT_VARIANCE_LABELS,
  type ShiftVarianceCode,
} from "@shared/shiftCashGovernance";
import { readShiftOutboxSummary, type ShiftOutboxSummary } from "@/lib/offline/outbox";
import {
  OutboxReadErrorOverridePanel,
  buildOutboxOverridePayload,
  canBypassUnreadableOutbox,
  isShiftOutboxUnreadable,
} from "@/components/shifts/OutboxReadErrorOverridePanel";

const fmtDT = (d: string | number | Date | null | undefined) => fmtDateTime(d);

export interface ShiftCloseDialogProps {
  closingShiftId: number | null;
  closingRowUserName?: string | null;
  isLoading: boolean;
  isReportError?: boolean;
  onRetryReport?: () => void;
  closeReportData?: {
    invoiceCount?: number;
    salesTotal?: string | number;
  } | null;
  closeReconciliation: any;
  isLegacyNegative: boolean;
  isOwner: boolean;
  closeExpected: Decimal | null;
  closeCounted: string;
  setCloseCounted: (v: string) => void;
  closeDiff: Decimal | null;
  closeHasVariance: boolean;
  varianceCls: (v: string | null) => string;
  legacySourceReceiptId: string;
  setLegacySourceReceiptId: (v: string) => void;
  legacyEvidenceNote: string;
  setLegacyEvidenceNote: (v: string) => void;
  legacyConfirmedZero: boolean;
  setLegacyConfirmedZero: (v: boolean) => void;
  legacyClientRequestId: string;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (params: {
    isLegacyNegative: boolean;
    closingShiftId: number;
    closeExpected: Decimal;
    legacySourceReceiptId: string;
    legacyEvidenceNote: string;
    legacyClientRequestId: string;
    closeCounted: string;
    countedBreakdown?: Record<string, number>;
    varianceReasonCode?: ShiftVarianceCode;
    varianceReason?: string;
    outboxReadErrorOverride?: {
      reason: string;
      errorMessage?: string;
      unreadableCount?: number;
    };
  }) => void;
}

export function ShiftCloseDialog({
  closingShiftId,
  closingRowUserName,
  isLoading,
  isReportError = false,
  onRetryReport,
  closeReportData,
  closeReconciliation,
  isLegacyNegative,
  isOwner,
  closeExpected,
  closeCounted,
  setCloseCounted,
  closeDiff,
  closeHasVariance,
  varianceCls,
  legacySourceReceiptId,
  setLegacySourceReceiptId,
  legacyEvidenceNote,
  setLegacyEvidenceNote,
  legacyConfirmedZero,
  setLegacyConfirmedZero,
  legacyClientRequestId,
  isPending,
  onClose,
  onSubmit,
}: ShiftCloseDialogProps) {
  const [varianceReasonCode, setVarianceReasonCode] = useState<ShiftVarianceCode | "">("");
  const [varianceReason, setVarianceReason] = useState("");
  const [countedBreakdown, setCountedBreakdown] = useState<Record<number, number>>({});
  const [outboxSummary, setOutboxSummary] = useState<ShiftOutboxSummary>({
    status: "ok",
    queued: 0,
    queuedTotal: 0,
    unreadableCount: 0,
  });
  const [outboxCheckTick, setOutboxCheckTick] = useState(0);
  const [outboxOverrideChecked, setOutboxOverrideChecked] = useState(false);
  const [outboxOverrideReason, setOutboxOverrideReason] = useState("");

  const countedDec = D(closeCounted || "0");
  const breakdownEntries = Object.entries(countedBreakdown).filter(([, qty]) => qty > 0);
  const breakdownTotal = breakdownEntries.reduce(
    (sum, [denom, qty]) => sum.plus(D(Number(denom)).times(qty)),
    D(0),
  );
  const requiresBreakdown = closeHasVariance && countedDec.gt(0);
  const hasValidBreakdown =
    !requiresBreakdown || (breakdownEntries.length > 0 && breakdownTotal.eq(countedDec));
  const outboxUnreadable = isShiftOutboxUnreadable(outboxSummary);
  const outboxBypassReady = canBypassUnreadableOutbox({
    summary: outboxSummary,
    isElevatedRole: true,
    overrideChecked: outboxOverrideChecked,
    overrideReason: outboxOverrideReason,
    managerApproval: null,
  });

  useEffect(() => {
    setVarianceReasonCode("");
    setVarianceReason("");
    setCountedBreakdown({});
    setOutboxOverrideChecked(false);
    setOutboxOverrideReason("");
    if (closingShiftId == null) {
      setOutboxSummary({ status: "ok", queued: 0, queuedTotal: 0, unreadableCount: 0 });
      return;
    }
    let active = true;
    void readShiftOutboxSummary(closingShiftId).then((res) => {
      if (active) setOutboxSummary(res);
    });
    return () => {
      active = false;
    };
  }, [closingShiftId, outboxCheckTick]);

  return (
    <Dialog
      open={closingShiftId != null}
      onOpenChange={(open) => {
        if (!open) {
          setVarianceReasonCode("");
          setVarianceReason("");
          setCountedBreakdown({});
          onClose();
        }
      }}
    >
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            إغلاق وردية #{closingShiftId} — {closingRowUserName ?? ""}
          </DialogTitle>
        </DialogHeader>
        {isLoading ? (
          <LoadingState />
        ) : isReportError ? (
          <div className="my-4 space-y-3 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-center text-sm">
            <p className="font-bold text-destructive">تعذّر تحميل تقرير الوردية من الخادم؛ أُوقف الإغلاق لمنع إقفال أو طباعة Z ناقص.</p>
            {onRetryReport && (
              <Button type="button" variant="outline" size="sm" onClick={onRetryReport}>
                إعادة تحميل التقرير
              </Button>
            )}
          </div>
        ) : (
          <>
            {outboxSummary.queued > 0 && (
              <div role="alert" className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/10 px-4 py-3 text-xs font-semibold text-foreground">
                تنبيه: توجد {outboxSummary.queued} عملية أوفلاين غير مُزامَنة على هذا الجهاز لهذه الوردية بصافي أثر نقدي ({fmtMoney(outboxSummary.queuedTotal)} د.ع) لم تدخل معادلة الإغلاق بعد.
              </div>
            )}
            <OutboxReadErrorOverridePanel
              summary={outboxSummary}
              isElevatedRole={true}
              overrideChecked={outboxOverrideChecked}
              onOverrideCheckedChange={setOutboxOverrideChecked}
              overrideReason={outboxOverrideReason}
              onOverrideReasonChange={setOutboxOverrideReason}
              managerApproval={null}
              onRetry={() => setOutboxCheckTick((n) => n + 1)}
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-xl border bg-primary/5 px-4 py-3">
                <div className="text-xs text-muted-foreground">النقد المتوقع تسليمه من الدرج</div>
                <div className="mt-0.5 text-lg font-extrabold tabular-nums text-primary" dir="ltr">
                  {closeExpected != null ? `${fmtMoney(closeExpected.toNumber())} د.ع` : "—"}
                </div>
              </div>
              <div className="rounded-xl border bg-muted/30 px-4 py-3">
                <div className="text-xs text-muted-foreground">ملخص فواتير البيع (للمعلومة)</div>
                <div className="mt-0.5 text-sm font-bold tabular-nums" dir="ltr">
                  {closeReportData?.invoiceCount ?? 0} فاتورة · {fmtMoney(Number(closeReportData?.salesTotal ?? 0))} د.ع
                </div>
              </div>
            </div>
            <ShiftCashReconciliation
              data={closeReconciliation}
              defaultExpandedKeys={[]}
              formatMoney={(value) =>
                value == null || value === "" ? "—" : fmtMoney(String(value))
              }
              formatDateTime={(value) => fmtDT(value)}
            />
            {isLegacyNegative && isOwner ? (
              <div className="space-y-4 rounded-xl border border-warning/40 bg-warning/5 p-4 text-sm">
                <div>
                  <p className="font-bold">معالجة رصيد سالب موروث — للمالك فقط</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    سيُسحب من الخزنة مبلغ {fmtMoney(closeExpected?.abs().toNumber() ?? 0)} د.ع
                    ويُضاف إلى هذه الوردية بسندَي تصحيح مترابطين، ثم يُثبت الرصيد والمعدود
                    والفرق صفراً وتُغلق الوردية. لن يتغير أي سند تاريخي.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="legacy-source-receipt" className="font-bold">
                    رقم إيصال السحب الموجود في الخزنة (إن وُجد)
                  </label>
                  <Input
                    id="legacy-source-receipt"
                    type="number"
                    min={1}
                    inputMode="numeric"
                    value={legacySourceReceiptId}
                    onChange={(event) => setLegacySourceReceiptId(event.target.value)}
                    placeholder="مثال: 2996"
                  />
                  <p className="text-xs text-muted-foreground">
                    يُستعمل لإثبات سلسلة الحيازة فقط؛ المتبقي منه يبقى في الخزنة.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="legacy-evidence-note" className="font-bold">
                    دليل وسبب المعالجة
                  </label>
                  <Textarea
                    id="legacy-evidence-note"
                    rows={3}
                    maxLength={1000}
                    value={legacyEvidenceNote}
                    onChange={(event) => setLegacyEvidenceNote(event.target.value)}
                    placeholder="اذكر نتيجة المراجعة، مصدر المبلغ، وتوجيه المالك…"
                  />
                </div>
                <label className="flex items-start gap-2 rounded-md border bg-background p-3 font-bold">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4"
                    checked={legacyConfirmedZero}
                    onChange={(event) => setLegacyConfirmedZero(event.target.checked)}
                  />
                  <span>أؤكد أن النقد الموجود فعلياً في درج هذه الوردية معدود ويساوي صفراً.</span>
                </label>
              </div>
            ) : isLegacyNegative ? (
              <div className="rounded-xl border border-destructive/60 bg-destructive/10 p-3 text-xs font-bold text-destructive">
                هذه وردية سالبة موروثة. لا يملك حق تمويلها وتصفيرها وإغلاقها إلا حساب المالك.
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border p-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="close-counted-cash"
                    className="block text-sm font-bold"
                  >
                    النقد المعدود (د.ع)
                  </label>
                  <MoneyInput
                    id="close-counted-cash"
                    value={closeCounted}
                    onChange={setCloseCounted}
                    placeholder="0"
                    ariaLabel="النقد المعدود عند إغلاق الوردية"
                    className="h-11 text-center text-lg font-extrabold"
                  />
                  {closeDiff != null && (
                    <div
                      className={`flex items-center gap-1 text-sm font-bold ${varianceCls(closeDiff.toFixed(2))}`}
                    >
                      <span>
                        الفرق: {closeDiff.gte(0) ? "+" : ""}
                        {fmtMoney(closeDiff.toNumber())} د.ع
                      </span>
                      {closeDiff.isZero() && (
                        <Check aria-hidden className="size-3.5" />
                      )}
                    </div>
                  )}
                </div>
                <CashCounter
                  value={countedBreakdown}
                  disabled={isPending}
                  onChange={(counts, totalIQD) => {
                    setCountedBreakdown(counts);
                    setCloseCounted(totalIQD);
                  }}
                />
                {requiresBreakdown && !hasValidBreakdown && (
                  <p className="text-xs font-semibold text-destructive">
                    تفصيل فئات النقد المعدود مطلوب ويجب أن يطابق المبلغ المعدود عند وجود فرق نقدي.
                  </p>
                )}
              </div>
            )}
            {!isLegacyNegative && closeHasVariance && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 space-y-2.5">
                <div>
                  <p className="text-xs font-bold text-foreground">
                    يوجد فرق نقدي ({closeDiff != null && closeDiff.gt(0) ? "زيادة" : "عجز"} بقيمة {closeDiff != null ? fmtMoney(closeDiff.abs().toNumber()) : 0} د.ع).
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    يرجى تحديد سبب الفرق وكتابة التبرير لاعتماده وإغلاق الوردية وتصفير نقد الدرج.
                  </p>
                </div>
                <div>
                  <label className="block text-[11px] font-bold mb-1">سبب الفرق:</label>
                  <AppSelect
                    value={varianceReasonCode}
                    onValueChange={(next) => setVarianceReasonCode(next as ShiftVarianceCode | "")}
                    className="w-full h-8 rounded-md border border-input bg-background px-2.5 py-1 text-xs shadow-sm"
                  >
                    <option value="">-- اختر سبب الفرق --</option>
                    {SHIFT_VARIANCE_CODES.map((code) => (
                      <option key={code} value={code}>
                        {SHIFT_VARIANCE_LABELS[code]}
                      </option>
                    ))}
                  </AppSelect>
                </div>
                <div>
                  <label className="block text-[11px] font-bold mb-1">بيان وتبرير الفرق:</label>
                  <Input
                    value={varianceReason}
                    onChange={(e) => setVarianceReason(e.target.value)}
                    placeholder="اكتب توضيحاً تفصيلياً لسبب الفرق..."
                    className="h-8 text-xs"
                  />
                </div>
              </div>
            )}
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            disabled={
              isPending ||
              isReportError ||
              closeExpected == null ||
              (outboxUnreadable && !outboxBypassReady) ||
              (isLegacyNegative
                ? !isOwner ||
                  legacyEvidenceNote.trim().length < 20 ||
                  !legacyConfirmedZero ||
                  !legacyClientRequestId
                : !closeCounted || !hasValidBreakdown || (closeHasVariance && (!varianceReasonCode || !varianceReason.trim())))
            }
            onClick={() => {
              if (closingShiftId == null || closeExpected == null) return;
              const normalizedBreakdown =
                breakdownEntries.length > 0 && breakdownTotal.eq(countedDec)
                  ? Object.fromEntries(
                      breakdownEntries.map(([denom, qty]) => [String(denom), qty]),
                    )
                  : undefined;
              onSubmit({
                isLegacyNegative,
                closingShiftId,
                closeExpected,
                legacySourceReceiptId,
                legacyEvidenceNote,
                legacyClientRequestId,
                closeCounted,
                countedBreakdown: normalizedBreakdown,
                varianceReasonCode: closeHasVariance && varianceReasonCode ? (varianceReasonCode as ShiftVarianceCode) : undefined,
                varianceReason: closeHasVariance && varianceReason.trim() ? varianceReason.trim() : undefined,
                outboxReadErrorOverride: buildOutboxOverridePayload({
                  summary: outboxSummary,
                  overrideChecked: outboxOverrideChecked,
                  overrideReason: outboxOverrideReason,
                }),
              });
            }}
          >
            {isPending
              ? "جارٍ التنفيذ…"
              : isLegacyNegative
                ? "تمويل من الخزنة وتصفير وإغلاق"
                : closeHasVariance
                  ? "إغلاق بالفرق المعتمد"
                  : "إغلاق"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
