import { useState, useEffect } from "react";
import { AlertTriangle, Check, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MoneyInput } from "@/components/form/MoneyInput";
import { CashCounter } from "@/components/CashCounter";
import { AppSelect } from "@/components/ui/AppSelect";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { fmtDate } from "@/lib/date";
import { D, fmt, formatIqd } from "@/lib/money";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { paymentMethodClass, paymentMethodLabel } from "@/lib/paymentMethod";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printShiftClose } from "@/lib/printing/print";
import { buildShiftCloseBreakdownProps } from "@/lib/printing/shiftRaster";
import { POS_STATION_LABEL, type PosStation } from "@shared/permissions";
import {
  SHIFT_VARIANCE_CODES,
  SHIFT_VARIANCE_LABELS,
  type ShiftVarianceCode,
} from "@shared/shiftCashGovernance";
import { ShiftCashReconciliationMini } from "../pos/ShiftCashReconciliationMini";
import { readShiftOutboxSummary, subscribeOutbox, type ShiftOutboxSummary } from "@/lib/offline/outbox";
import {
  OutboxReadErrorOverridePanel,
  buildOutboxOverridePayload,
  canBypassUnreadableOutbox,
  isShiftOutboxUnreadable,
} from "@/components/shifts/OutboxReadErrorOverridePanel";

export interface ReceptionShiftCloseDialogProps {
  open: boolean;
  onClose: () => void;
  shift: NonNullable<RouterOutputs["shifts"]["current"]>;
  branchName: string;
  cashierName: string;
  isElevatedRole: boolean;
}

export function ReceptionShiftCloseDialog({
  open,
  onClose,
  shift,
  branchName,
  cashierName,
  isElevatedRole,
}: ReceptionShiftCloseDialogProps) {
  const utils = trpc.useUtils();
  const meQ = trpc.auth.me.useQuery();
  const [counted, setCounted] = useState("");
  const [countedBreakdown, setCountedBreakdown] = useState<Record<number, number>>({});
  const [varianceReasonCode, setVarianceReasonCode] = useState<ShiftVarianceCode | "">("");
  const [varianceReason, setVarianceReason] = useState("");
  const [managerApproval, setManagerApproval] = useState<ManagerApprovalInput | null>(null);
  const [showManagerApproval, setShowManagerApproval] = useState(false);
  const [blindPreview, setBlindPreview] = useState<{
    expectedCash: string;
    variance: string;
    approverName?: string | null;
  } | null>(null);
  const [pendingBlindApproval, setPendingBlindApproval] = useState(false);
  const [outboxSummary, setOutboxSummary] = useState<ShiftOutboxSummary>({
    status: "ok",
    queued: 0,
    queuedTotal: 0,
    unreadableCount: 0,
  });
  const [outboxCheckTick, setOutboxCheckTick] = useState(0);
  const [outboxOverrideChecked, setOutboxOverrideChecked] = useState(false);
  const [outboxOverrideReason, setOutboxOverrideReason] = useState("");
  const [counterSticky, setCounterSticky] = useState(false);

  useEffect(() => {
    if (!open) {
      setOutboxSummary({ status: "ok", queued: 0, queuedTotal: 0, unreadableCount: 0 });
      return;
    }
    let active = true;
    const load = () => {
      void readShiftOutboxSummary(shift.id).then((res) => {
        if (active) setOutboxSummary(res);
      });
    };
    load();
    const off = subscribeOutbox(load);
    return () => {
      active = false;
      off();
    };
  }, [open, shift.id, outboxCheckTick]);

  useEffect(() => {
    if (!open) {
      setCounted("");
      setCountedBreakdown({});
      setVarianceReasonCode("");
      setVarianceReason("");
      setManagerApproval(null);
      setShowManagerApproval(false);
      setBlindPreview(null);
      setPendingBlindApproval(false);
      setOutboxOverrideChecked(false);
      setOutboxOverrideReason("");
      setCounterSticky(false);
    }
  }, [open, shift.id]);

  // تقرير الوردية (Z) — يُحمَّل فقط عند فتح نافذة الإغلاق.
  const reportQ = trpc.shifts.report.useQuery(
    { shiftId: shift.id },
    { enabled: open, staleTime: 0 }
  );

  const previewCloseVarianceM = trpc.shifts.close.useMutation({
    onSuccess: (res, vars) => {
      if (!("previewOnly" in res)) return;
      if (vars.managerApproval) setManagerApproval(vars.managerApproval);
      setBlindPreview({
        expectedCash: res.expectedCash,
        variance: res.variance,
        approverName: res.approverName,
      });
      setPendingBlindApproval(false);
      setShowManagerApproval(false);
    },
    onError: (e) => {
      notify.err(e);
    },
  });

  const closeShiftM = trpc.shifts.close.useMutation({
    onSuccess: async (r) => {
      if ("previewOnly" in r) return;
      const freshRep =
        (await utils.shifts.report.fetch({ shiftId: r.shiftId }).catch(() => null)) ??
        reportQ.data;
      const rep = freshRep;
      const deptLabel = shift.shiftType && shift.shiftType in POS_STATION_LABEL
        ? POS_STATION_LABEL[shift.shiftType as PosStation]
        : "الاستقبال";
      void printShiftClose({
        shiftId: r.shiftId,
        openedAt: shift.openedAt ?? null,
        closedAt: new Date(),
        cashierName,
        branchName,
        departmentName: deptLabel,
        openingBalance: r.openingBalance,
        invoiceCount: rep?.invoiceCount ?? 0,
        salesTotal: rep?.salesTotal ?? "0",
        discountsTotal: rep?.discountTotal ?? "0",
        returnsTotal: rep?.returnsTotal ?? "0",
        payments: (rep?.payments ?? []).map((p) => ({
          method: p.method,
          direction: p.direction as "IN" | "OUT",
          count: Number(p.count),
          total: p.total,
        })),
        expectedCash: r.expectedCash,
        countedCash: r.countedCash,
        variance: r.variance,
        heldDepositsCount: rep?.heldDepositsCount ?? 0,
        heldDepositsTotal: rep?.heldDepositsTotal ?? "0",
        ...buildShiftCloseBreakdownProps(rep),
        treasuryReturn: r.treasuryReturn
          ? {
              amount: r.countedCash,
              referenceNumber: r.treasuryReturn.handoverNumber,
            }
          : null,
      }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      if (r.treasuryReturn) {
        notify.ok(
          `أُغلقت الوردية ورُحّل ${formatIqd(r.countedCash)} إلى الخزينة تلقائياً`,
          `سند الترحيل ${r.treasuryReturn.handoverNumber}`,
        );
      }
      onClose();
      await utils.shifts.current.invalidate();
    },
    onError: (e) => {
      releaseReservedPrintWindow();
      if (e.message.includes("BLIND_CLOSE_VARIANCE_REQUIRED")) {
        setPendingBlindApproval(true);
        setShowManagerApproval(true);
        notify.warn(
          "يوجد فرق نقدي في الدرج",
          "يتطلب الأمر مصادقة مدير الفرع لكشف الفرق وتوثيق السبب وإتمام الإغلاق.",
        );
        return;
      }
      notify.err(e);
    },
  });

  const closeShiftPending = closeShiftM.isPending;
  useEffect(() => {
    if (!open || showManagerApproval) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !closeShiftPending) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, showManagerApproval, closeShiftPending, onClose]);

  // رقم الخادم نفسه الذي يفرضه closeShift (DRAWER فقط)؛ نستخدم Decimal لتفادي كسور الفاصلة العائمة.
  const outboxUnreadable = isShiftOutboxUnreadable(outboxSummary);
  const outboxBypassReady = canBypassUnreadableOutbox({
    summary: outboxSummary,
    isElevatedRole,
    overrideChecked: outboxOverrideChecked,
    overrideReason: outboxOverrideReason,
    managerApproval,
  });
  const closeBlocked = outboxSummary.queued > 0 || (outboxUnreadable && !outboxBypassReady);
  const reportMissing = reportQ.isError || !reportQ.data;
  const isBlindMode = reportQ.data?.blindMode === true || reportQ.data?.expectedCash == null;
  const expectedD =
    !isBlindMode && reportQ.data?.expectedCash != null
      ? D(reportQ.data.expectedCash).plus(D(outboxSummary.queuedTotal))
      : blindPreview != null
        ? D(blindPreview.expectedCash).plus(D(outboxSummary.queuedTotal))
        : null;
  const recExpected = expectedD?.toNumber() ?? null;
  const countedD = counted ? D(counted) : null;
  const showRecExpected = expectedD != null;
  const recDiffD = showRecExpected && expectedD != null && countedD != null ? countedD.minus(expectedD) : null;
  const recDiff = recDiffD?.toNumber() ?? null;
  const hasRecVariance = recDiffD != null && recDiffD.abs().gt("0.005");

  const shiftUserId = (shift as { userId?: number | null }).userId;
  const isOwnShift =
    shiftUserId != null &&
    meQ.data?.id != null &&
    Number(shiftUserId) === Number(meQ.data.id);
  const canSelfApproveVariance =
    meQ.data != null &&
    (meQ.data.isOwner === true ||
      meQ.data.role === "admin" ||
      (isElevatedRole && meQ.data.role === "manager" && shiftUserId != null && !isOwnShift));
  const breakdownEntries = Object.entries(countedBreakdown).filter(([, qty]) => qty > 0);
  const breakdownTotal = breakdownEntries.reduce(
    (sum, [denom, qty]) => sum.plus(D(Number(denom)).times(qty)),
    D(0),
  );
  const requiresBreakdown = hasRecVariance && countedD != null && countedD.gt(0);
  const hasValidBreakdown =
    !requiresBreakdown || (breakdownEntries.length > 0 && countedD != null && breakdownTotal.eq(countedD));

  const canCloseWithVariance =
    hasValidBreakdown &&
    !!(varianceReasonCode && varianceReason.trim()) &&
    (canSelfApproveVariance || Boolean(managerApproval));

  if (!open) return null;

  const nonCashRows = (reportQ.data?.payments ?? []).filter((p) => Number(p.total) > 0 && p.method !== "CASH");
  let cardIn = D(0);
  let cardOut = D(0);
  for (const p of nonCashRows) {
    if (p.method !== "CARD") continue;
    if (p.direction === "IN") cardIn = cardIn.plus(D(p.total));
    else cardOut = cardOut.plus(D(p.total));
  }
  const hasCard = cardIn.gt(0) || cardOut.gt(0);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-card p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-1 text-lg font-extrabold">إغلاق الوردية #{shift.id}</h3>
        <p className="mb-4 text-xs text-muted-foreground">{fmtDate(new Date())}</p>
        {outboxSummary.queued > 0 && (
          <div role="alert" className="mb-4 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/10 p-3 text-xs font-semibold text-foreground">
            <div className="flex items-center gap-1.5 font-extrabold">
              <AlertTriangle aria-hidden className="size-4 shrink-0 text-[var(--sem-warn)]" />
              توجد {outboxSummary.queued} فاتورة غير مُزامَنة لهذه الوردية ({formatIqd(outboxSummary.queuedTotal)})
            </div>
            <p className="mt-1 text-muted-foreground">
              أكمل مزامنة العمليات المحلية أولاً قبل إغلاق الوردية لضمان تطابق Z-Report مع الصندوق.
            </p>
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
        {reportQ.isLoading ? (
          <div className="py-6 text-center text-muted-foreground">جارٍ تجهيز ملخص اليوم…</div>
        ) : reportMissing ? (
          <div className="my-4 space-y-3 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-center text-sm">
            <p className="font-bold text-destructive">تعذّر تحميل تقرير الوردية من الخادم؛ أُوقف الإغلاق لمنع طباعة تقرير Z صفري.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void reportQ.refetch()}>
              إعادة تحميل التقرير
            </Button>
          </div>
        ) : (
          <>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/35 px-3 py-2 text-xs">
              <span className="text-muted-foreground">ملخص فواتير البيع</span>
              <span className="font-bold tabular-nums text-foreground">
                {reportQ.data?.invoiceCount ?? 0} فاتورة · {fmt(Number(reportQ.data?.salesTotal ?? 0))} د.ع
              </span>
            </div>
            {Number(reportQ.data?.heldDepositsCount ?? 0) > 0 && (
              <div className="mb-2 flex items-center justify-between rounded-lg border border-border/60 px-3 py-1.5 text-xs">
                <span className="text-muted-foreground">عرابين طلبات لم تُثبَّت ({reportQ.data?.heldDepositsCount})</span>
                <span className="font-bold tabular-nums" dir="ltr">{fmt(Number(reportQ.data?.heldDepositsTotal ?? 0))} د.ع</span>
              </div>
            )}

            {/* تفصيل وبيان نقد الوردية ومصادر النقد المتوقع */}
            <ShiftCashReconciliationMini
              cashReconciliation={reportQ.data?.cashReconciliation}
              invoiceCount={reportQ.data?.invoiceCount ?? 0}
              salesTotal={reportQ.data?.salesTotal ?? "0"}
              openingBalance={Number(shift.openingBalance ?? 0)}
              expectedCash={recExpected}
              showExpected={showRecExpected}
            />

            {nonCashRows.length > 0 && (
              <div className="my-2.5 rounded-xl border border-border/70 bg-[color-mix(in_oklch,var(--pos-card-pay)_6%,transparent)] p-3 text-xs space-y-1.5">
                <div className="font-extrabold text-foreground">مطابقة مقبوضات البطاقة (خارج نقد الدرج)</div>
                {nonCashRows.map((p) => (
                  <div key={`${p.method}-${p.direction}`} className="flex items-center justify-between py-0.5">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-semibold", paymentMethodClass(p.method))}>
                        {p.method === "CARD" && <CardBrandLogos size="xs" />}
                        <span>{paymentMethodLabel(p.method)}</span>
                      </span>
                      <span className="text-muted-foreground">{p.direction === "IN" ? "وارد" : "صادر"} ({p.count})</span>
                    </span>
                    <span className={cn("font-bold tabular-nums", p.direction === "OUT" ? "text-destructive" : "text-foreground")} dir="ltr">
                      {fmt(Number(p.total))} د.ع
                    </span>
                  </div>
                ))}
                {hasCard && (
                  <div className="flex items-center justify-between border-t border-dashed border-border pt-1.5 font-extrabold">
                    <span>صافي البطاقة</span>
                    <span className="tabular-nums text-[var(--pos-card-pay)]" dir="ltr">
                      {fmt(cardIn.minus(cardOut).toNumber())} د.ع
                    </span>
                  </div>
                )}
                <p className="text-2xs text-muted-foreground leading-relaxed">
                  مبيعات البطاقة تُحوَّل مباشرة للحساب المصرفي ولا تدخل في عدّ نقد الدرج؛ عدّ النقد الورقي الموجود أمامك فقط.
                </p>
              </div>
            )}
            <div className="my-4 space-y-1.5">
              <label htmlFor="rec-counted-cash" className="block text-sm font-bold">
                المبلغ الذي عددته في الدرج (د.ع)
              </label>
              <MoneyInput
                id="rec-counted-cash"
                value={counted}
                onChange={(value) => {
                  setCounted(value);
                }}
                placeholder="0"
                ariaLabel="النقد المعدود عند إغلاق الوردية"
                className="h-12 text-center text-lg font-extrabold"
              />
              {!showRecExpected && (
                <p className="text-xs text-muted-foreground">
                  عدّ ما في الصندوق فعلياً ثم اضغط «إغلاق وطباعة Z» للمطابقة الآلية.
                </p>
              )}
            </div>
            {recDiff !== null && (
              <div
                className={cn(
                  "mt-2 inline-flex flex-wrap items-center gap-1 text-sm font-bold",
                  recDiff < 0 ? "text-destructive" : "text-[var(--sem-pos)]",
                )}
              >
                <span>
                  الفرق: {recDiff >= 0 ? "+" : ""}
                  {fmt(recDiff)} د.ع
                </span>
                {recDiff === 0 && (
                  <span className="inline-flex items-center gap-1">
                    <Check aria-hidden className="size-3.5" /> مطابق تماماً
                  </span>
                )}
                {recDiff > 0 && <span>(زيادة)</span>}
                {recDiff < 0 && <span>(عجز)</span>}
              </div>
            )}
            {(hasRecVariance || counterSticky) && (
              <div className="mt-3 rounded-lg border bg-background p-2.5 space-y-2">
                <CashCounter
                  value={countedBreakdown}
                  disabled={closeShiftM.isPending}
                  onChange={(counts, totalIQD) => {
                    setCounterSticky(true);
                    setCountedBreakdown(counts);
                    setCounted(totalIQD);
                  }}
                />
                {requiresBreakdown && !hasValidBreakdown && (
                  <p className="text-xs font-semibold text-destructive">
                    تفصيل فئات النقد المعدود مطلوب ويجب أن يطابق المبلغ المعدود عند وجود فرق نقدي.
                  </p>
                )}
              </div>
            )}
            {hasRecVariance && (
              <div className="mt-4 space-y-3 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3.5">
                <div>
                  <p className="text-sm font-extrabold text-foreground">
                    يوجد فرق نقدي ({recDiff != null && recDiff > 0 ? "زيادة" : "عجز"} بقيمة {recDiff != null ? fmt(Math.abs(recDiff)) : 0} د.ع)
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {canSelfApproveVariance
                      ? "بصفتك مخوّلاً بالاعتماد، يرجى إدخال تفصيل فئات النقد وتحديد سبب الفرق وبيانه وتصفير الدرج."
                      : isOwnShift && meQ.data?.role === "manager"
                        ? "فصل مهام: لا يجوز اعتماد فرق ورديتك الشخصية ذاتياً — أدخل تفصيل فئات النقد وسبب الفرق واطلب مصادقة مدير آخر أو مسؤول النظام."
                        : "إنهاء الوردية بفرق نقدي يتطلب تفصيل فئات النقد وتوثيق السبب وبيانه واعتماده من مدير الفرع."}
                  </p>
                </div>

                <div className="space-y-2.5">
                  {!canSelfApproveVariance && (
                    <div>
                      <label className="block text-xs font-bold mb-1">اعتماد المدير للفرق:</label>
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
                          طلب مصادقة المدير لاعتماد فرق الوردية
                        </Button>
                      )}
                    </div>
                  )}

                  <div>
                    <label htmlFor="rec-variance-reason-code" className="block text-xs font-bold mb-1">سبب الفرق:</label>
                    <AppSelect
                      id="rec-variance-reason-code"
                      value={varianceReasonCode}
                      onValueChange={(val) => setVarianceReasonCode((val || "") as ShiftVarianceCode | "")}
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
                    <label htmlFor="rec-variance-reason-text" className="block text-xs font-bold mb-1">بيان وتبرير الفرق:</label>
                    <input
                      id="rec-variance-reason-text"
                      type="text"
                      value={varianceReason}
                      onChange={(e) => setVarianceReason(e.target.value)}
                      placeholder="اكتب توضيحاً تفصيلياً لسبب الفرق..."
                      className="w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm"
                    />
                  </div>
                </div>
              </div>
            )}
            <div className="mt-5 flex gap-2.5">
              <Button variant="outline" className="flex-1" onClick={onClose}>
                إلغاء
              </Button>
              <Button
                className="flex-1"
                disabled={!counted || reportMissing || closeShiftM.isPending || closeBlocked || (hasRecVariance && !canCloseWithVariance)}
                onClick={() => {
                  if (reportMissing) return;
                  reservePrintWindow();
                  const needsApproval =
                    ((hasRecVariance && !canSelfApproveVariance) || (outboxUnreadable && !isElevatedRole)) &&
                    Boolean(managerApproval);
                  const normalizedBreakdown =
                    breakdownEntries.length > 0 && countedD != null && breakdownTotal.eq(countedD)
                      ? Object.fromEntries(breakdownEntries.map(([denom, qty]) => [String(denom), qty]))
                      : undefined;
                  closeShiftM.mutate({
                    shiftId: shift.id,
                    countedCash: counted,
                    countedBreakdown: normalizedBreakdown,
                    varianceReasonCode: hasRecVariance && varianceReasonCode ? (varianceReasonCode as ShiftVarianceCode) : undefined,
                    varianceReason: hasRecVariance && varianceReason.trim() ? varianceReason.trim() : undefined,
                    managerApproval: needsApproval ? managerApproval ?? undefined : undefined,
                    outboxReadErrorOverride: buildOutboxOverridePayload({
                      summary: outboxSummary,
                      overrideChecked: outboxOverrideChecked,
                      overrideReason: outboxOverrideReason,
                    }),
                  });
                }}
              >
                {closeShiftM.isPending
                  ? "جارٍ الإغلاق…"
                  : reportMissing
                    ? "تعذّر تحميل التقرير"
                    : outboxSummary.queued > 0
                      ? "أكمل المزامنة أولاً"
                      : outboxUnreadable && !outboxBypassReady
                        ? "فحص الأوفلاين أو تجاوز مدير"
                        : hasRecVariance
                      ? canCloseWithVariance
                        ? canSelfApproveVariance
                          ? "إغلاق معتمد وطباعة Z"
                          : "إغلاق باعتماد المدير وطباعة Z"
                        : canSelfApproveVariance
                          ? "حدد سبب الفرق وبيانه"
                          : "يتطلب اعتماد المدير وبيان السبب"
                      : "إغلاق وطباعة Z"}
              </Button>
            </div>
          </>
        )}
      </div>
      {showManagerApproval && (
        <ManagerApprovalDialog
          zIndexClass="z-[120]"
          title="اعتماد مدير — فرق نقدية الوردية"
          description="إنهاء الوردية بفرق نقدي يتطلب مصادقة مدير الفرع أو الإدارة العامة برمز PIN أو الشارة أو كلمة المرور."
          onCancel={() => setShowManagerApproval(false)}
          onApprove={(approval) => {
            if (isBlindMode && !blindPreview && (pendingBlindApproval || hasRecVariance || counted.trim() !== "")) {
              previewCloseVarianceM.mutate({
                shiftId: shift.id,
                countedCash: counted || "0",
                managerApproval: approval,
                previewOnly: true,
              });
              return;
            }
            setManagerApproval(approval);
            setShowManagerApproval(false);
          }}
        />
      )}
    </div>
  );
}
