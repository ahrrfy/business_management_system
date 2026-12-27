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
import { Check, ShieldCheck } from "lucide-react";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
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
  closingRowUserId?: number | null;
  closingRowUserName?: string | null;
  currentUserId?: number | null;
  currentUserRole?: string | null;
  isLoading: boolean;
  isReportError?: boolean;
  onRetryReport?: () => void;
  closeReportData?: {
    invoiceCount?: number;
    salesTotal?: string | number;
    blindMode?: boolean;
    blindCountProtected?: boolean;
  } | null;
  isBlindMode?: boolean;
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
    managerApproval?: ManagerApprovalInput;
    outboxReadErrorOverride?: {
      reason: string;
      errorMessage?: string;
      unreadableCount?: number;
    };
  }) => void;
}

export function ShiftCloseDialog({
  closingShiftId,
  closingRowUserId,
  closingRowUserName,
  currentUserId,
  currentUserRole,
  isLoading,
  isReportError = false,
  onRetryReport,
  closeReportData,
  isBlindMode = false,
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
  const [managerApproval, setManagerApproval] = useState<ManagerApprovalInput | null>(null);
  const [showManagerApproval, setShowManagerApproval] = useState(false);

  const isElevatedRole = isOwner || currentUserRole === "admin" || currentUserRole === "manager";
  const isOwnShift =
    closingRowUserId != null &&
    currentUserId != null &&
    Number(closingRowUserId) === Number(currentUserId);
  const canSelfApproveVariance =
    isOwner || currentUserRole === "admin" || (currentUserRole === "manager" && !isOwnShift);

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
    isElevatedRole,
    overrideChecked: outboxOverrideChecked,
    overrideReason: outboxOverrideReason,
    managerApproval,
  });

  useEffect(() => {
    setVarianceReasonCode("");
    setVarianceReason("");
    setCountedBreakdown({});
    setOutboxOverrideChecked(false);
    setOutboxOverrideReason("");
    setManagerApproval(null);
    setShowManagerApproval(false);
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
              isElevatedRole={isElevatedRole}
              overrideChecked={outboxOverrideChecked}
              onOverrideCheckedChange={setOutboxOverrideChecked}
              overrideReason={outboxOverrideReason}
              onOverrideReasonChange={setOutboxOverrideReason}
              managerApproval={managerApproval}
              onRequestManagerApproval={() => setShowManagerApproval(true)}
              onClearManagerApproval={() => setManagerApproval(null)}
              onRetry={() => setOutboxCheckTick((n) => n + 1)}
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-xl border bg-primary/5 px-4 py-3">
                <div className="text-xs text-muted-foreground">النقد المتوقع تسليمه من الدرج</div>
                <div
                  className={`mt-0.5 tabular-nums ${isBlindMode ? "text-sm font-bold text-muted-foreground" : "text-lg font-extrabold text-primary"}`}
                  dir={isBlindMode ? "rtl" : "ltr"}
                >
                  {isBlindMode
                    ? "محجوب للجرد الأعمى"
                    : closeExpected != null
                      ? `${fmtMoney(closeExpected.toNumber())} د.ع`
                      : "—"}
                </div>
              </div>
              <div className="rounded-xl border bg-muted/30 px-4 py-3">
                <div className="text-xs text-muted-foreground">ملخص فواتير البيع (للمعلومة)</div>
                <div className="mt-0.5 text-sm font-bold tabular-nums" dir="ltr">
                  {closeReportData?.invoiceCount ?? 0} فاتورة · {fmtMoney(Number(closeReportData?.salesTotal ?? 0))} د.ع
                </div>
              </div>
            </div>
            {isBlindMode ? (
              <div className="rounded-xl border border-border/70 bg-muted/25 px-4 py-3 text-xs text-muted-foreground">
                يُحجب النقد المتوقع وتفصيل حركات الدرج قبل تثبيت العدّ الفعلي التزاماً بالجرد الأعمى. أدخل النقد المعدود في الدرج لإتمام الإغلاق.
              </div>
            ) : (
              <ShiftCashReconciliation
                data={closeReconciliation}
                defaultExpandedKeys={[]}
                formatMoney={(value) =>
                  value == null || value === "" ? "—" : fmtMoney(String(value))
                }
                formatDateTime={(value) => fmtDT(value)}
              />
            )}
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
              <div className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3.5 space-y-2.5">
                <div>
                  <p className="text-xs font-bold text-foreground">
                    يوجد فرق نقدي ({closeDiff != null && closeDiff.gt(0) ? "زيادة" : "عجز"} بقيمة {closeDiff != null ? fmtMoney(closeDiff.abs().toNumber()) : 0} د.ع).
                  </p>
                  <p className="text-2xs text-muted-foreground mt-0.5">
                    {canSelfApproveVariance
                      ? "يرجى تحديد سبب الفرق وكتابة التبرير لاعتماده وإغلاق الوردية وتصفير نقد الدرج."
                      : isOwnShift && currentUserRole === "manager"
                        ? "فصل مهام: لا يجوز اعتماد فرق ورديتك الشخصية ذاتياً — اطلب مصادقة مدير آخر أو مسؤول النظام مع بيان سبب الفرق."
                        : "إغلاق الوردية بفرق نقدي يتطلب مصادقة مدير مع توثيق سبب الفرق وبيانه."}
                  </p>
                </div>
                {!canSelfApproveVariance && (
                  <div>
                    <label className="block text-2xs font-bold mb-1">اعتماد المدير للفرق:</label>
                    {managerApproval ? (
                      <div className="flex items-center justify-between rounded-md border bg-background px-3 py-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-bold text-[var(--sem-pos)]">
                          <ShieldCheck aria-hidden className="size-4 shrink-0" />
                          تم التحقق من اعتماد المدير
                        </span>
                        <Button type="button" variant="ghost" size="sm" className="h-6 text-xs" onClick={() => setManagerApproval(null)}>
                          إلغاء
                        </Button>
                      </div>
                    ) : (
                      <Button type="button" variant="outline" size="sm" className="w-full text-xs font-bold" onClick={() => setShowManagerApproval(true)}>
                        طلب مصادقة مدير آخر / مسؤول النظام
                      </Button>
                    )}
                  </div>
                )}
                <div>
                  <label htmlFor="shift-close-variance-reason" className="block text-2xs font-bold mb-1">سبب الفرق:</label>
                  <AppSelect
                    id="shift-close-variance-reason"
                    aria-label="سبب الفرق"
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
                  <label htmlFor="shift-variance-reason" className="block text-2xs font-bold mb-1">بيان وتبرير الفرق:</label>
                  <Input
                    id="shift-variance-reason"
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
              (!isBlindMode && closeExpected == null) ||
              outboxSummary.queued > 0 ||
              (outboxUnreadable && !outboxBypassReady) ||
              (isLegacyNegative
                ? !isOwner ||
                  legacyEvidenceNote.trim().length < 20 ||
                  !legacyConfirmedZero ||
                  !legacyClientRequestId
                : !closeCounted ||
                  !hasValidBreakdown ||
                  (closeHasVariance && (!varianceReasonCode || !varianceReason.trim() || (!canSelfApproveVariance && !managerApproval))))
            }
            onClick={() => {
              if (closingShiftId == null || (!isBlindMode && closeExpected == null)) return;
              const effectiveExpected = closeExpected ?? D(0);
              const normalizedBreakdown =
                breakdownEntries.length > 0 && breakdownTotal.eq(countedDec)
                  ? Object.fromEntries(
                      breakdownEntries.map(([denom, qty]) => [String(denom), qty]),
                    )
                  : undefined;
              const needsApproval =
                ((closeHasVariance && !canSelfApproveVariance) || (outboxUnreadable && !isElevatedRole)) &&
                Boolean(managerApproval);
              onSubmit({
                isLegacyNegative,
                closingShiftId,
                closeExpected: effectiveExpected,
                legacySourceReceiptId,
                legacyEvidenceNote,
                legacyClientRequestId,
                closeCounted,
                countedBreakdown: normalizedBreakdown,
                varianceReasonCode: closeHasVariance && varianceReasonCode ? (varianceReasonCode as ShiftVarianceCode) : undefined,
                varianceReason: closeHasVariance && varianceReason.trim() ? varianceReason.trim() : undefined,
                managerApproval: needsApproval ? managerApproval ?? undefined : undefined,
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
              : outboxSummary.queued > 0
                ? "أكمل مزامنة الأوفلاين أولاً"
                : isLegacyNegative
                  ? "تمويل من الخزنة وتصفير وإغلاق"
                  : closeHasVariance
                    ? "إغلاق بالفرق المعتمد"
                    : "إغلاق"}
          </Button>
        </DialogFooter>
      </DialogContent>
      {showManagerApproval && (
        <ManagerApprovalDialog
          zIndexClass="z-[120]"
          title="اعتماد مدير — إغلاق وردية بفرق نقدي"
          description="أدخل بيانات مدير آخر أو مسؤول النظام لاعتماد إغلاق الوردية."
          onCancel={() => setShowManagerApproval(false)}
          onApprove={(approval) => {
            setManagerApproval(approval);
            setShowManagerApproval(false);
          }}
        />
      )}
    </Dialog>
  );
}
