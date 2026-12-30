// نافذة إغلاق الوردية (عدّ النقد · المطابقة · Z-report).
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { fmtDate } from "@/lib/date";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { D, formatIqd } from "@/lib/money";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printShiftClose } from "@/lib/printing/print";
import { buildShiftCloseBreakdownProps } from "@/lib/printing/shiftRaster";
import { readShiftOutboxSummary, subscribeOutbox, type ShiftOutboxSummary } from "@/lib/offline/outbox";
import {
  OutboxReadErrorOverridePanel,
  buildOutboxOverridePayload,
  canBypassUnreadableOutbox,
  isShiftOutboxUnreadable,
} from "@/components/shifts/OutboxReadErrorOverridePanel";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useEffect, useState } from "react";
import { Check, AlertTriangle } from "lucide-react";
import { paymentMethodLabel, paymentMethodClass } from "@/lib/paymentMethod";
import { POS_STATION_LABEL, type PosStation } from "@shared/permissions";
import { MoneyInput } from "@/components/form/MoneyInput";
import { CashCounter } from "@/components/CashCounter";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { ShieldCheck } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  SHIFT_VARIANCE_CODES,
  SHIFT_VARIANCE_LABELS,
  type ShiftVarianceCode,
} from "@shared/shiftCashGovernance";
import { type ShiftData, fmt, type PosColors as C } from "./posShared";
import { useModalFocus } from "./useModalFocus";
import { ShiftCashReconciliationMini } from "./ShiftCashReconciliationMini";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";

export interface ShiftCloseDialogProps {
  C: C;
  shift: ShiftData;
  branchId: number;
  onClose: () => void;
  onClosed: () => void;
  me: RouterOutputs["auth"]["me"] | undefined;
  branches: RouterOutputs["branches"]["list"] | undefined;
}

export function ShiftCloseDialog({ C, shift, branchId, onClose, onClosed, me, branches }: ShiftCloseDialogProps) {
  const modalRef = useModalFocus<HTMLDivElement>();
  const [counted, setCounted] = useState("");
  const [managerApproval, setManagerApproval] = useState<ManagerApprovalInput | null>(null);
  const [showManagerApproval, setShowManagerApproval] = useState(false);
  const [blindPreview, setBlindPreview] = useState<{
    expectedCash: string;
    variance: string;
    approverName?: string | null;
  } | null>(null);
  const [pendingBlindApproval, setPendingBlindApproval] = useState(false);
  const utils = trpc.useUtils();

  // ش٤ أوفلاين — حارس الطابور: إغلاق الوردية وثمة مبيعات غير مُزامنة يترك نقداً في الدرج بلا
  // فواتير في Z ⇒ محجوب افتراضياً؛ المدير/الأدمن يتجاوز بإقرار صريح (تُرحَّل لاحقاً وتدخل
  // الوردية موسومةً «مُزامنة لاحقاً» في التقرير). محصور بوردية الكاشير الحالية كي لا تحجبها مبيعات محطة أخرى.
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
    let alive = true;
    const load = () => {
      void readShiftOutboxSummary(shift?.id).then((s) => {
        if (alive) setOutboxSummary(s);
      });
    };
    load();
    const off = subscribeOutbox(load);
    return () => { alive = false; off(); };
  }, [shift?.id, outboxCheckTick]);
  const outboxQueued = { count: outboxSummary.queued, total: outboxSummary.queuedTotal };
  const outboxUnreadable = isShiftOutboxUnreadable(outboxSummary);

  const reportQ = trpc.shifts.report.useQuery(
    { shiftId: shift!.id },
    { enabled: !!shift }
  );
  const report = reportQ.data;

  const previewCloseVariance = trpc.shifts.close.useMutation({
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

  const closeShift = trpc.shifts.close.useMutation({
    onSuccess: async (r) => {
      if ("previewOnly" in r) return;
      const freshRep =
        (await utils.shifts.report.fetch({ shiftId: r.shiftId }).catch(() => null)) ??
        report;
      const rep = freshRep;
      const deptLabel = shift?.shiftType && shift.shiftType in POS_STATION_LABEL
        ? POS_STATION_LABEL[shift.shiftType as PosStation]
        : undefined;
      void printShiftClose({
        shiftId:        r.shiftId,
        openedAt:       shift?.openedAt ?? null,
        closedAt:       new Date(),
        cashierName:    me?.name ?? "كاشير",
        branchName:     (branches ?? []).find((b) => Number(b.id) === branchId)?.name ?? `فرع #${branchId}`,
        departmentName: deptLabel,
        openingBalance: r.openingBalance,
        invoiceCount:   rep?.invoiceCount ?? 0,
        salesTotal:     rep?.salesTotal ?? "0",
        discountsTotal: rep?.discountTotal ?? "0",
        returnsTotal:   rep?.returnsTotal ?? "0",
        heldDepositsCount: rep?.heldDepositsCount ?? 0,
        heldDepositsTotal: rep?.heldDepositsTotal ?? "0",
        shopPaidDeliverySummary: rep?.shopPaidDeliverySummary ?? null,
        payments:       (rep?.payments ?? []).map((p) => ({
          method:    p.method,
          direction: p.direction as "IN" | "OUT",
          count:     Number(p.count),
          total:     p.total,
        })),
        expectedCash: r.expectedCash,
        countedCash:  r.countedCash,
        variance:     r.variance,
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
      await utils.shifts.current.invalidate();
      onClosed();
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
      notify.errBig(e);
    },
  });

  const [varianceReasonCode, setVarianceReasonCode] = useState<ShiftVarianceCode | "">("");
  const [varianceReason, setVarianceReason] = useState("");
  const [countedBreakdown, setCountedBreakdown] = useState<Record<number, number>>({});

  useEffect(() => {
    setVarianceReasonCode("");
    setVarianceReason("");
    setCountedBreakdown({});
    setManagerApproval(null);
    setShowManagerApproval(false);
    setBlindPreview(null);
    setPendingBlindApproval(false);
    setOutboxOverrideChecked(false);
    setOutboxOverrideReason("");
  }, [shift?.id]);

  // النقد المتوقع يأتي من نفس مصدر حقيقة closeShift على الخادم (DRAWER حصراً).
  const openingD    = D(shift?.openingBalance ?? 0);
  const isBlindMode =
    report?.blindMode === true ||
    report?.blindCountProtected === true ||
    report?.expectedCash == null;
  // ش٤: النقد غير المُزامَن موجود فيزيائياً بالدرج ⇒ يدخل المتوقع المعروض للعدّ.
  const expectedD   =
    !isBlindMode && report?.expectedCash != null
      ? D(report.expectedCash).plus(D(outboxQueued.total))
      : blindPreview != null
        ? D(blindPreview.expectedCash).plus(D(outboxQueued.total))
        : null;
  const countedD    = counted ? D(counted) : null;
  const isElevatedRole = me?.role === "admin" || me?.role === "manager" || me?.isOwner === true;
  const shiftUserId = (shift as { userId?: number | null } | null)?.userId;
  const isOwnShift = shiftUserId != null && me?.id != null && Number(shiftUserId) === Number(me.id);
  const canSelfApproveVariance =
    me?.isOwner === true || me?.role === "admin" || (me?.role === "manager" && shiftUserId != null && !isOwnShift);
  const showExpected = expectedD != null;
  const diffD       = showExpected && expectedD != null && countedD != null ? countedD.minus(expectedD) : null;
  const hasVariance = diffD != null && diffD.abs().gt("0.005");

  const breakdownEntries = Object.entries(countedBreakdown).filter(([, qty]) => qty > 0);
  const breakdownTotal = breakdownEntries.reduce(
    (sum, [denom, qty]) => sum.plus(D(Number(denom)).times(qty)),
    D(0),
  );
  const requiresBreakdown = hasVariance && countedD != null && countedD.gt(0);
  const hasValidBreakdown =
    !requiresBreakdown || (breakdownEntries.length > 0 && countedD != null && breakdownTotal.eq(countedD));

  const canCloseWithVariance =
    hasValidBreakdown &&
    !!(varianceReasonCode && varianceReason.trim()) &&
    (canSelfApproveVariance || Boolean(managerApproval));
  const outboxBypassReady = canBypassUnreadableOutbox({
    summary: outboxSummary,
    isElevatedRole,
    overrideChecked: outboxOverrideChecked,
    overrideReason: outboxOverrideReason,
    managerApproval,
  });
  const closeBlocked = outboxQueued.count > 0 || (outboxUnreadable && !outboxBypassReady);
  const reportMissing = reportQ.isError || !report;

  const closeDisabled = !counted || reportMissing || closeShift.isPending || closeBlocked || (hasVariance && !canCloseWithVariance);
  const closeLabel = closeShift.isPending
    ? ACTION_LABELS.closing
    : reportMissing
      ? "تعذّر تحميل التقرير"
      : outboxQueued.count > 0
        ? "أكمل المزامنة أولاً"
        : outboxUnreadable && !outboxBypassReady
          ? "فحص الأوفلاين أو تجاوز مدير"
          : hasVariance
            ? canCloseWithVariance
              ? canSelfApproveVariance
                ? "إغلاق معتمد وطباعة Z"
                : "إغلاق باعتماد المدير وطباعة Z"
              : canSelfApproveVariance
                ? "حدد سبب الفرق وبيانه"
                : "يتطلب اعتماد المدير وبيان السبب"
            : "إغلاق وطباعة Z";
  // متغيّرات عددية للعرض ولتفادي تغييرات JSX الأكبر
  const openingBal  = openingD.toNumber();
  const diff        = diffD?.toNumber() ?? null;

  return (
    <div onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgb(0 0 0/.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, direction: "rtl", fontFamily: "'Cairo', system-ui, sans-serif" }}>
      <div onClick={(e) => e.stopPropagation()} ref={modalRef} role="dialog" aria-modal="true" aria-label="إغلاق الوردية"
        style={{ background: C.card, borderRadius: 18, padding: "24px 26px", width: "min(490px, 96vw)", boxShadow: "0 24px 64px rgb(0 0 0/.32)", animation: "popIn .2s ease", maxHeight: "90vh", overflowY: "auto" }}>

        <div style={{ fontWeight: 900, fontSize: 19, marginBottom: 4, color: C.fg }}>إغلاق الوردية #{shift?.id}</div>
        <div style={{ fontSize: 12.5, color: C.mutedFg, marginBottom: 14 }}>
          {fmtDate(new Date())}
        </div>

        {reportQ.isLoading ? (
          <div style={{ padding: "24px 0", textAlign: "center", color: C.mutedFg }}>جارٍ تحميل التقرير…</div>
        ) : reportQ.isError || !report ? (
          <div className="my-4 space-y-3 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-center text-sm">
            <p className="font-bold text-destructive">تعذّر تحميل تقرير الوردية من الخادم؛ أُوقف الإغلاق لمنع طباعة تقرير Z صفري.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void reportQ.refetch()}>
              إعادة تحميل التقرير
            </Button>
          </div>
        ) : (
          <>
            {/* ملخص الفواتير للمعلومة فقط */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, padding: "8px 12px", background: "color-mix(in oklch, var(--muted) 35%, transparent)", borderRadius: 10, marginBottom: 6 }}>
              <span style={{ color: C.mutedFg }}>ملخص فواتير البيع</span>
              <span style={{ fontWeight: 700, color: C.fg }}>
                {report?.invoiceCount ?? 0} فاتورة · {fmt(Number(report?.salesTotal ?? 0))} د.ع
              </span>
            </div>

            {outboxQueued.count > 0 && (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, padding: "7px 10px", background: C.amberSoft, borderRadius: 8, marginBottom: 8, color: C.fg }}>
                <span>مبيعات غير مُزامنة (نقدها بالدرج)</span>
                <span style={{ fontWeight: 700 }}>{outboxQueued.count} فاتورة · {fmt(outboxQueued.total)} د.ع</span>
              </div>
            )}

            {/* تفصيل وبيان نقد الوردية ومصادر النقد المتوقع */}
            <ShiftCashReconciliationMini
              cashReconciliation={report?.cashReconciliation}
              invoiceCount={report?.invoiceCount ?? 0}
              salesTotal={report?.salesTotal ?? "0"}
              openingBalance={openingBal}
              expectedCash={expectedD?.toNumber() ?? 0}
              showExpected={showExpected}
            />

            {/* طرق الدفع غير النقدية (البطاقة) مع صافي المطابقة */}
            {(() => {
              const nonCashRows = (report?.payments ?? []).filter((p) => Number(p.total) > 0 && p.method !== "CASH");
              if (nonCashRows.length === 0) return null;
              let cardIn = D(0);
              let cardOut = D(0);
              for (const p of nonCashRows) {
                if (p.method !== "CARD") continue;
                if (p.direction === "IN") cardIn = cardIn.plus(D(p.total));
                else cardOut = cardOut.plus(D(p.total));
              }
              const hasCard = cardIn.gt(0) || cardOut.gt(0);
              return (
                <div style={{ margin: "10px 0", padding: "10px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: "color-mix(in oklch, var(--pos-card-pay) 6%, transparent)" }}>
                  <div style={{ fontSize: 12, color: C.fg, fontWeight: 800, marginBottom: 6 }}>مطابقة مقبوضات البطاقة (خارج نقد الدرج)</div>
                  {nonCashRows.map((p) => (
                    <div key={`${p.method}-${p.direction}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, padding: "4px 0" }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-semibold ${paymentMethodClass(p.method)}`}>
                          {p.method === "CARD" && <CardBrandLogos size="xs" />}
                          <span>{paymentMethodLabel(p.method)}</span>
                        </span>
                        <span style={{ color: C.mutedFg }}>{p.direction === "IN" ? "وارد" : "صادر"} ({p.count})</span>
                      </span>
                      <span style={{ fontWeight: 700, color: p.direction === "OUT" ? "var(--pos-danger-ink, var(--pos-danger))" : C.fg, direction: "ltr" }}>{fmt(Number(p.total))} د.ع</span>
                    </div>
                  ))}
                  {hasCard && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6, paddingTop: 6, borderTop: `1px dashed ${C.border}`, fontSize: 12.5, fontWeight: 800, color: C.fg }}>
                      <span>صافي البطاقة</span>
                      <span style={{ direction: "ltr", color: "var(--pos-card-pay-ink, var(--pos-card-pay))" }}>{fmt(cardIn.minus(cardOut).toNumber())} د.ع</span>
                    </div>
                  )}
                  <div style={{ marginTop: 6, fontSize: "var(--text-xs)", color: C.mutedFg, lineHeight: 1.5 }}>
                    مبيعات البطاقة تُحوَّل مباشرة للحساب المصرفي ولا تدخل في عدّ نقد الدرج؛ عدّ النقد الورقي الموجود أمامك فقط.
                  </div>
                </div>
              );
            })()}

            <div style={{ marginTop: 16 }}>
              <label htmlFor="pos-counted-cash" style={{ display: "block", marginBottom: 6, fontSize: 13, fontWeight: 800, color: C.fg }}>
                النقد المعدود (د.ع)
              </label>
              <MoneyInput
                id="pos-counted-cash"
                value={counted}
                onChange={(value) => {
                  setCounted(value);
                }}
                placeholder="0"
                ariaLabel="النقد المعدود عند إغلاق الوردية"
                className="h-12 text-center text-lg font-extrabold"
              />
              {!showExpected && (
                <div style={{ marginTop: 6, fontSize: 12, color: C.mutedFg }}>
                  عدّ ما في الصندوق فعلياً ثم اضغط «إغلاق وطباعة Z» للمطابقة الآلية.
                </div>
              )}
              {diff !== null && (
                <div style={{ marginTop: 7, fontSize: 14, fontWeight: 700, color: diff >= 0 ? "var(--pos-primary-ink, var(--pos-success))" : "var(--pos-danger-ink, var(--pos-danger))", display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                  <span>الفرق: {diff >= 0 ? "+" : ""}{fmt(diff)} د.ع</span>
                  {diff === 0 && <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}><Check aria-hidden size={14} strokeWidth={3} /> مطابق تماماً</span>}
                  {diff > 0  && <span>(زيادة)</span>}
                  {diff < 0  && <span>(عجز)</span>}
                </div>
              )}
            </div>

            {(hasVariance || counterSticky) && (
              <div className="mt-3 rounded-lg border bg-background p-2.5 space-y-2">
                <CashCounter
                  value={countedBreakdown}
                  disabled={closeShift.isPending}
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

            {hasVariance && (
              <div style={{ marginTop: 14, padding: 12, border: `1.5px solid ${C.amber}`, borderRadius: 9, background: C.amberSoft }}>
                <div style={{ fontSize: 13, fontWeight: 800, color: C.fg, marginBottom: 6 }}>
                  يوجد فرق نقدي ({diffD != null && diffD.gt(0) ? "زيادة" : "عجز"} بقيمة {diffD != null ? fmt(diffD.abs().toNumber()) : 0} د.ع)
                </div>
                <div style={{ fontSize: 12, color: C.mutedFg, marginBottom: 10 }}>
                  {canSelfApproveVariance
                    ? "بصفتك مخوّلاً بالاعتماد، يرجى إدخال تفصيل فئات النقد وتحديد سبب الفرق وبيانه لإغلاق الوردية وتصفير الدرج."
                    : isOwnShift && me?.role === "manager"
                      ? "فصل مهام: لا يجوز اعتماد فرق ورديتك الشخصية ذاتياً — أدخل تفصيل فئات النقد وسبب الفرق واطلب مصادقة مدير آخر أو مسؤول النظام."
                      : "إغلاق الوردية مع وجود فرق نقدي يتطلب تفصيل فئات النقد وتوثيق سبب الفرق وبيانه وموافقة مدير الفرع."}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {!canSelfApproveVariance && (
                    <div>
                      <label style={{ display: "block", fontSize: 12, fontWeight: 700, marginBottom: 4, color: C.fg }}>
                        اعتماد المدير للفرق:
                      </label>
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
                    <label htmlFor="pos-variance-reason-code" style={{ display: "block", fontSize: 12, fontWeight: 700, marginBottom: 4, color: C.fg }}>
                      سبب الفرق:
                    </label>
                    <AppSelect
                      id="pos-variance-reason-code"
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
                    <label htmlFor="pos-variance-reason-text" style={{ display: "block", fontSize: 12, fontWeight: 700, marginBottom: 4, color: C.fg }}>
                      بيان وتبرير الفرق:
                    </label>
                    <input
                      id="pos-variance-reason-text"
                      type="text"
                      value={varianceReason}
                      onChange={(e) => setVarianceReason(e.target.value)}
                      placeholder="اكتب توضيحاً تفصيلياً لسبب الفرق..."
                      style={{ width: "100%", height: 36, borderRadius: 6, border: `1px solid ${C.border}`, background: C.card, color: C.fg, padding: "0 8px", fontSize: 12.5 }}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* ش٤ أوفلاين: لا مصدر مالي قبل ترحيل الفاتورة، لذلك لا يوجد تجاوز للإغلاق. */}
            {outboxQueued.count > 0 && (
              <div style={{ marginTop: 14, padding: "10px 12px", background: C.amberSoft, border: `1.5px solid ${C.amber}`, borderRadius: 9, fontSize: 12.5, color: C.fg }}>
                <div style={{ fontWeight: 800, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <AlertTriangle aria-hidden size={15} /> توجد {outboxQueued.count} فاتورة غير مُزامنة ({fmt(outboxQueued.total)} د.ع)
                </div>
                <div style={{ marginTop: 4, color: C.mutedFg }}>
                  أكمل المزامنة قبل الإغلاق (شارة المزامنة أسفل الشاشة) — نقدها في الدرج ولن تظهر في Z قبل الترحيل.
                </div>
                <div style={{ marginTop: 6, fontWeight: 700 }}>
                  لا يمكن الإغلاق قبل مزامنة الفواتير، حتى بصلاحية المدير.
                </div>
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

            <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
              <button type="button" onClick={onClose}
                style={{ flex: 1, height: 46, background: C.card, border: `1.5px solid ${C.border}`, borderRadius: 9, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 700, color: C.fg }}>
                إلغاء
              </button>
              <button
                type="button"
                disabled={closeDisabled}
                onClick={() => {
                  if (!shift || !report) return;
                  reservePrintWindow();
                  const needsApproval =
                    ((hasVariance && !canSelfApproveVariance) || (outboxUnreadable && !isElevatedRole)) &&
                    Boolean(managerApproval);
                  const normalizedBreakdown =
                    breakdownEntries.length > 0 && countedD != null && breakdownTotal.eq(countedD)
                      ? Object.fromEntries(breakdownEntries.map(([denom, qty]) => [String(denom), qty]))
                      : undefined;
                  closeShift.mutate({
                    shiftId: shift.id,
                    countedCash: counted,
                    countedBreakdown: normalizedBreakdown,
                    varianceReasonCode: hasVariance && varianceReasonCode ? (varianceReasonCode as ShiftVarianceCode) : undefined,
                    varianceReason: hasVariance && varianceReason.trim() ? varianceReason.trim() : undefined,
                    managerApproval: needsApproval ? managerApproval ?? undefined : undefined,
                    outboxReadErrorOverride: buildOutboxOverridePayload({
                      summary: outboxSummary,
                      overrideChecked: outboxOverrideChecked,
                      overrideReason: outboxOverrideReason,
                    }),
                  });
                }}
                style={{ flex: 1, height: 46, background: closeDisabled ? C.muted : C.danger, color: closeDisabled ? C.mutedFg : "#fff", border: "none", borderRadius: 9, cursor: closeDisabled ? "not-allowed" : "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 700 }}>
                {closeLabel}
              </button>
            </div>
          </>
        )}
      </div>
      {showManagerApproval && (
        <ManagerApprovalDialog
          zIndexClass="z-[120]"
          title="اعتماد مدير — فرق نقدية الوردية"
          description="إغلاق الوردية بفرق نقدي يتطلب مصادقة مدير الفرع أو الإدارة العامة برمز PIN أو الشارة أو كلمة المرور."
          onCancel={() => setShowManagerApproval(false)}
          onApprove={(approval) => {
            if (isBlindMode && !blindPreview && (pendingBlindApproval || hasVariance || counted.trim() !== "")) {
              previewCloseVariance.mutate({
                shiftId: shift!.id,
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
