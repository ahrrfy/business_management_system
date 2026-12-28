import { useEffect, useMemo, useRef, useState } from "react";
import { CheckSquare, Printer, Receipt, ShieldCheck, Square, Undo2, Unlock } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { MonthPicker, thisMonth } from "@/components/form/MonthPicker";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { exportRows } from "@/lib/export";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D, fmtAr, round2 } from "@/lib/money";
import type {
  CommissionPayoutStatusPrint,
  CommissionStatementV2Data,
} from "@/lib/printing/printCommissionV2";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";

export const STATUS_LABEL: Record<string, string> = { draft: "مسوّدة", approved: "معتمدة" };
export const STATUS_CLS: Record<string, string> = {
  draft: "badge-stock-low",
  approved: "badge-status-active",
};
export const BASIS_LABEL: Record<string, string> = {
  NET_SALES: "صافي المبيعات",
  COLLECTED: "المحصّل فعلياً",
  PROFIT: "صافي الربح",
};

export type RunDetail = NonNullable<RouterOutputs["commissions"]["runs"]["get"]>;
export type RunLine = RunDetail["lines"][number];
export type DigitalReviewData = RouterOutputs["commissions"]["runs"]["reviewDigitalDifferences"];
export type ReverseDisburseInput = RouterInputs["commissions"]["runs"]["reverseDisbursement"];

export type LineDetailShape = {
  tierMode?: "TARGET_PCT" | "AMOUNT_SLAB";
  tierThreshold?: string | null;
  planName?: string;
  planBasis?: "NET_SALES" | "COLLECTED" | "PROFIT";
  saleEntryCount?: number;
  returnEntryCount?: number;
  workOrderCount?: number;
  fulfilledOrderCount?: number;
  noTarget?: boolean;
  perInvoiceCommission?: string;
  eligibleInvoiceShareCount?: string;
  splitSuspectCount?: number;
  historicalClawback?: string;
  badDebtWriteOffs?: string;
  activityBounties?: {
    workOrderBounty?: string;
    fulfillerBounty?: string;
    totalBounties?: string;
  };
  cashierBonus?: {
    eligible?: boolean;
    bonusAmount?: string;
    reason?: string | null;
  };
};

export function resolveLinePayoutStatus(run: RunDetail, l: RunLine): CommissionPayoutStatusPrint {
  if (run.status !== "approved") return "draft";
  if (l.standaloneReceipt) return "standalone_paid";
  if (run.payrollRunId != null) {
    return run.linkedPayrollStatus === "paid" ? "payroll_paid" : "payroll_captured";
  }
  return "approved_pending";
}

export function buildStatementData(run: RunDetail, l: RunLine): CommissionStatementV2Data {
  const d = (l.detail ?? {}) as LineDetailShape;
  return {
    runId: Number(run.id),
    period: run.period,
    statusLabel: STATUS_LABEL[run.status] ?? run.status,
    employeeName: l.employeeName,
    position: l.position,
    branchName: l.branchName ?? null,
    planName: l.planName ?? d.planName ?? "—",
    planBasis: d.planBasis ?? l.planBasis ?? "NET_SALES",
    tierMode: d.tierMode ?? "TARGET_PCT",
    baseSales: l.baseSales,
    baseReturns: l.baseReturns,
    consignDeduction: l.baseConsignDeduction,
    badDebtWriteOffs: d.badDebtWriteOffs ?? "0",
    carryIn: l.carryIn,
    effectiveBase: l.effectiveBase,
    targetAmount: l.targetAmount,
    achievementPct: l.achievementPct,
    tierApplied: l.tierIndex != null,
    tierThreshold: d.tierThreshold,
    ratePct: l.ratePct,
    fixedBonus: l.fixedBonus,
    perInvoiceCommission: d.perInvoiceCommission ?? "0",
    eligibleInvoiceShareCount: d.eligibleInvoiceShareCount ?? null,
    activityBounties: d.activityBounties ?? null,
    cashierBonus: d.cashierBonus ?? null,
    historicalClawback: d.historicalClawback ?? "0",
    commissionAmount: l.commissionAmount,
    carryOut: l.carryOut,
    payoutStatus: resolveLinePayoutStatus(run, l),
    payrollRunId: run.payrollRunId != null ? Number(run.payrollRunId) : null,
    standaloneVoucherNumber: l.standaloneReceipt?.voucherNumber ?? null,
    standalonePaidAt: l.standaloneReceipt?.paidAt ? fmtDate(l.standaloneReceipt.paidAt) : null,
    computedAt: fmtDate(run.computedAt),
  };
}

export function exportCommissionRunExcel(run: RunDetail, lines: RunLine[]) {
  const enriched = lines.map((l) => {
    const d = (l.detail ?? {}) as LineDetailShape;
    const payout = resolveLinePayoutStatus(run, l);
    const payoutAr =
      payout === "standalone_paid"
        ? `صُرفت مستقلة (${l.standaloneReceipt?.voucherNumber ?? "—"})`
        : payout === "payroll_paid"
          ? `صُرفت بالرواتب #${run.payrollRunId ?? ""}`
          : payout === "payroll_captured"
            ? `مُدرجة بالرواتب #${run.payrollRunId ?? ""}`
            : payout === "approved_pending"
              ? "معتمدة بانتظار الصرف"
              : "مسوّدة";
    return {
      employeeName: l.employeeName,
      branchName: l.branchName ?? "—",
      planName: l.planName ?? d.planName ?? "—",
      planBasis: BASIS_LABEL[d.planBasis ?? l.planBasis ?? "NET_SALES"] ?? "صافي المبيعات",
      baseSales: l.baseSales,
      baseReturns: l.baseReturns,
      baseConsignDeduction: l.baseConsignDeduction,
      badDebtWriteOffs: d.badDebtWriteOffs ?? "0.00",
      carryIn: l.carryIn,
      effectiveBase: l.effectiveBase,
      targetAmount: l.targetAmount,
      achievementPct: l.achievementPct,
      ratePct: l.ratePct,
      fixedBonus: l.fixedBonus,
      perInvoiceCommission: d.perInvoiceCommission ?? "0.00",
      activityBounties: d.activityBounties?.totalBounties ?? "0.00",
      cashierBonus: d.cashierBonus?.bonusAmount ?? "0.00",
      historicalClawback: d.historicalClawback ?? "0.00",
      commissionAmount: l.commissionAmount,
      carryOut: l.carryOut,
      payoutStatus: payoutAr,
    };
  });
  exportRows(enriched, {
    filename: `عمولات-${run.period}`,
    title: `كشف عمولات ${run.period} — ${STATUS_LABEL[run.status]}`,
    columns: [
      { key: "employeeName", header: "الموظف" },
      { key: "branchName", header: "الفرع" },
      { key: "planName", header: "الخطة" },
      { key: "planBasis", header: "الأساس" },
      { key: "baseSales", header: "المبيعات", money: true },
      { key: "baseReturns", header: "المرتجعات", money: true },
      { key: "baseConsignDeduction", header: "خصم الأمانة", money: true },
      { key: "badDebtWriteOffs", header: "ديون معدومة", money: true },
      { key: "carryIn", header: "مرحَّل من السابق", money: true },
      { key: "effectiveBase", header: "المبلغ المحتسَب عليه", money: true },
      { key: "targetAmount", header: "الهدف", money: true },
      { key: "achievementPct", header: "نسبة التحقيق ٪" },
      { key: "ratePct", header: "النسبة ٪" },
      { key: "fixedBonus", header: "مكافأة ثابتة", money: true },
      { key: "perInvoiceCommission", header: "عمولة الفواتير", money: true },
      { key: "activityBounties", header: "حوافز الأنشطة", money: true },
      { key: "cashierBonus", header: "حافز مطابقة الدرج", money: true },
      { key: "historicalClawback", header: "استرداد عكسي", money: true },
      { key: "commissionAmount", header: "العمولة المستحقة", money: true },
      { key: "carryOut", header: "يُرحَّل للقادم", money: true },
      { key: "payoutStatus", header: "حالة الصرف" },
    ],
  });
}

export function ComputeRunDialog({
  open,
  onOpenChange,
  period,
  onPeriodChange,
  canCompute,
  isPending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  period: string;
  onPeriodChange: (next: string) => void;
  canCompute: boolean;
  isPending: boolean;
  onSubmit: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onOpenChange(false)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>احتساب عمولات شهر</DialogTitle>
          <DialogDescription>
            لكل بائع: صافي فواتيره (بعد الخصم) ناقص مرتجعات الشهر — والمرتجع يُخصم من البائع الأصلي لا من غيره —
            ثمّ يُضاف المرحَّل من الشهر السابق. فاتورة أمر الشغل تُحسب لمن أنشأ أمر الشغل لا لمن سلّمه.
            وإن خرج المجموع سالباً رُحِّل إلى الشهر التالي.
          </DialogDescription>
        </DialogHeader>
        <div className="py-2 flex justify-center">
          <MonthPicker value={period} onChange={onPeriodChange} max={thisMonth()} ariaLabel="شهر الاحتساب" />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>إلغاء</Button>
          <Button onClick={onSubmit} disabled={!canCompute || isPending}>
            {isPending ? "جارٍ الاحتساب…" : "احتساب"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ReopenRunDialog({
  open,
  onOpenChange,
  run,
  reason,
  onReasonChange,
  isPending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  run: RunDetail | null;
  reason: string;
  onReasonChange: (next: string) => void;
  isPending: boolean;
  onSubmit: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onOpenChange(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>إعادة فتح تشغيلة العمولات للمراجعة — {run?.period ?? ""}</DialogTitle>
          <DialogDescription>
            ستعود التشغيلة إلى حالة «مسوّدة» مع رفع رقم النسخة وتسجيل سبب الإجراء في سجل التدقيق. إذا وُجدت ذمم استرداد عكسي غير مستقطعة سيتم عكسها ذرّياً.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 py-1">
          <Label htmlFor="comm-reopen-reason">سبب إعادة الفتح (إلزامي)</Label>
          <Textarea
            id="comm-reopen-reason"
            rows={3}
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder="مثال: تصحيح خطة عمولة موظف أو إدراج هدف مبيعات ناقص قبل الاعتماد النهائي…"
            maxLength={500}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            إلغاء
          </Button>
          <Button
            disabled={reason.trim().length < 3 || isPending || !run}
            onClick={onSubmit}
          >
            <Unlock className="size-4" /> {isPending ? "جارٍ التنفيذ…" : "تأكيد إعادة الفتح"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DigitalPayoutHoldDialog({
  open,
  onOpenChange,
  run,
  note,
  onNoteChange,
  isPending,
  reviewData,
  reviewLoading,
  reviewErrorMessage,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  run: RunDetail | null;
  note: string;
  onNoteChange: (next: string) => void;
  isPending: boolean;
  reviewData: DigitalReviewData | undefined;
  reviewLoading: boolean;
  reviewErrorMessage: string | null;
  onSubmit: () => void;
}) {
  const rows = reviewData?.rows ?? [];
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onOpenChange(false)}>
      <DialogContent className="sm:max-w-2xl max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>مراجعة فروقات الكروت الرقمية وفك التعليق — {run?.period ?? ""}</DialogTitle>
          <DialogDescription>
            هذا الإجراء لا يغيّر أي مبالغ تاريخية مجمّدة، بل يوثّق شهادة مراجعة المالك في سجل التدقيق ويفكّ تعليق digitalPayoutHold لإتاحة الاعتماد أو التقاط الرواتب أو الصرف المستقل وإقفال الشهر.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 overflow-y-auto pe-1 py-1 text-xs">
          {run?.digitalPayoutHold && (
            <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-[var(--sem-warn)]">
              عدد الموظفين المتأثرين بلقطة الكروت الرقمية القديمة:{" "}
              <b>{run.digitalPayoutHold.affectedEmployeeCount}</b>
            </div>
          )}
          {run?.status === "approved" && (
            <div className="space-y-2">
              <div className="font-semibold text-foreground">تقرير مقارنة اللقطة المجمدة مع استبعاد الكروت الرقمية:</div>
              {reviewLoading ? (
                <p className="text-muted-foreground">جارٍ تحليل الفروقات…</p>
              ) : reviewErrorMessage ? (
                <p className="text-destructive">{reviewErrorMessage}</p>
              ) : rows.length === 0 ? (
                <p className="text-muted-foreground">لا توجد صفوف مقارنة.</p>
              ) : (
                <div className="max-h-56 overflow-y-auto rounded border">
                  <Table className="text-xs">
                    <TableHeader className="bg-muted/50">
                      <TableRow>
                        <TableHead>الموظف</TableHead>
                        <TableHead className="text-end">الوعاء المجمّد</TableHead>
                        <TableHead className="text-end">الوعاء بعد الاستبعاد</TableHead>
                        <TableHead className="text-end">الفرق</TableHead>
                        <TableHead className="text-center">مصادر رقمية</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((r) => (
                        <TableRow key={r.lineId}>
                          <TableCell className="font-medium">{r.employeeName}</TableCell>
                          <TableCell className="text-end tabular-nums" dir="ltr">
                            {iqd(r.original.netBase)}
                          </TableCell>
                          <TableCell className="text-end tabular-nums" dir="ltr">
                            {iqd(r.current.netBase)}
                          </TableCell>
                          <TableCell
                            className={`text-end tabular-nums font-semibold ${D(r.delta.netBase).isZero() ? "" : "text-money-negative"}`}
                            dir="ltr"
                          >
                            {iqd(r.delta.netBase)}
                          </TableCell>
                          <TableCell className="text-center tabular-nums">
                            {r.digitalSources.length}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="comm-digital-hold-note">شهادة وملاحظة المالك لفك التعليق (إلزامي، 5 أحرف فأكثر)</Label>
            <Textarea
              id="comm-digital-hold-note"
              rows={3}
              value={note}
              onChange={(e) => onNoteChange(e.target.value)}
              placeholder="مثال: تمت مراجعة حركات الكروت الرقمية للشهر واعتماد المبالغ التاريخية كما هي مع استبعاد الكروت من التشغيلات اللاحقة…"
              maxLength={500}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            إلغاء
          </Button>
          <Button
            disabled={!run || note.trim().length < 5 || isPending}
            onClick={onSubmit}
          >
            <ShieldCheck className="size-4" />{" "}
            {isPending ? "جارٍ التوثيق…" : "تصديق وفك التعليق"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RunLineDetailDialog({
  run,
  detailLine,
  onClose,
  onPrintThermal,
  onPrintA4,
}: {
  run: RunDetail | null;
  detailLine: RunLine | null;
  onClose: () => void;
  onPrintThermal: (line: RunLine) => void;
  onPrintA4: (line: RunLine) => void;
}) {
  return (
    <Dialog open={!!detailLine} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>تفاصيل الاحتساب — {detailLine?.employeeName}</DialogTitle>
        </DialogHeader>
        {detailLine && run && (() => {
          const d = (detailLine.detail ?? {}) as LineDetailShape;
          const row = (label: string, value: React.ReactNode, cls = "") => (
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">{label}</span>
              <span className={`tabular-nums ${cls}`} dir="ltr">{value}</span>
            </div>
          );
          return (
            <div className="space-y-2 py-1">
              {row("الخطة", `${d.planName ?? detailLine.planName ?? "—"} (${BASIS_LABEL[d.planBasis ?? detailLine.planBasis ?? "NET_SALES"] ?? "صافي المبيعات"})`)}
              {detailLine.branchName && row("الفرع", detailLine.branchName)}
              {row("عدد فواتير البيع / المرتجع", `${d.saleEntryCount ?? 0} / ${d.returnEntryCount ?? 0}`)}
              {row("المبيعات", iqd(detailLine.baseSales))}
              {row("المرتجعات", `−${iqd(detailLine.baseReturns)}`, "text-money-negative")}
              {D(detailLine.baseConsignDeduction ?? "0").gt(0) &&
                row("خصم بضاعة الأمانة", `−${iqd(detailLine.baseConsignDeduction)}`, "text-muted-foreground")}
              {D(d.badDebtWriteOffs ?? "0").gt(0) &&
                row("ديون معدومة مشطوبة", `−${iqd(d.badDebtWriteOffs)}`, "text-money-negative")}
              {row("مرحَّل من الشهر السابق", iqd(detailLine.carryIn))}
              <div className="border-t pt-2">{row("المبلغ المحتسَب عليه", iqd(detailLine.effectiveBase), "font-bold")}</div>
              {detailLine.targetAmount != null && row("هدفه الشهري", iqd(detailLine.targetAmount))}
              {detailLine.achievementPct != null && row("نسبة تحقيق الهدف", `${fmtAr(detailLine.achievementPct)}%`)}
              {d.noTarget && (
                <p className="text-xs text-destructive">لا هدف محدَّداً لهذا الشهر — وخطة «حسب نسبة تحقيق الهدف» بلا هدف تعطي صفراً. حدّد هدفه من تبويب «الأهداف الشهرية» ثم أعد الاحتساب.</p>
              )}
              {row(
                "المستوى المطبَّق",
                detailLine.tierIndex != null ? `من ${d.tierThreshold ?? "?"} ← ${fmtAr(detailLine.ratePct)}%` : "لم يبلغ أي مستوى",
              )}
              {D(detailLine.fixedBonus).gt(0) && row("مكافأة ثابتة", `+${iqd(detailLine.fixedBonus)}`, "text-money-positive")}
              {D(d.perInvoiceCommission ?? "0").gt(0) &&
                row("عمولة الفاتورة الواحدة المقطوعة", `+${iqd(d.perInvoiceCommission)}`, "text-money-positive")}
              {D(d.activityBounties?.totalBounties ?? "0").gt(0) &&
                row("حوافز الأنشطة (أوامر شغل / متجر)", `+${iqd(d.activityBounties?.totalBounties)}`, "text-money-positive")}
              {D(d.cashierBonus?.bonusAmount ?? "0").gt(0) &&
                row("حافز مطابقة درج الكاشير", `+${iqd(d.cashierBonus?.bonusAmount)}`, "text-money-positive")}
              {D(d.historicalClawback ?? "0").gt(0) &&
                row("استرداد عكسي من أشهر سابقة", `−${iqd(d.historicalClawback)}`, "text-money-negative")}
              <div className="border-t pt-2">
                {row(
                  "العمولة المستحقّة",
                  iqd(detailLine.commissionAmount),
                  `font-bold ${D(detailLine.commissionAmount).lt(0) ? "text-money-negative" : "text-money-positive"}`,
                )}
              </div>
              {!D(detailLine.carryOut).isZero() && row("يُرحَّل للشهر القادم", iqd(detailLine.carryOut), "text-money-negative")}
              {detailLine.standaloneReceipt && (
                <div className="border-t pt-2 space-y-1">
                  {row("سند الصرف المستقل", detailLine.standaloneReceipt.voucherNumber ?? `#${detailLine.standaloneReceipt.receiptId}`, "font-mono text-money-positive")}
                </div>
              )}
            </div>
          );
        })()}
        <DialogFooter className="gap-1.5">
          {detailLine && (
            <>
              <Button size="sm" variant="outline" onClick={() => onPrintThermal(detailLine)}>
                <Receipt className="size-3.5" aria-hidden /> حراري 80مم
              </Button>
              <Button size="sm" variant="outline" onClick={() => onPrintA4(detailLine)}>
                <Printer className="size-3.5" aria-hidden /> A4
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" onClick={onClose}>إغلاق</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function CommissionReverseDisburseDialog({
  open,
  onOpenChange,
  run,
  isOwner,
  defaultBranchId,
  isPending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  run: RunDetail | null;
  isOwner: boolean;
  defaultBranchId: number | null;
  isPending: boolean;
  onSubmit: (payload: ReverseDisburseInput) => void;
}) {
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: open });
  const [branchId, setBranchId] = useState<string>("");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [selectedLineIds, setSelectedLineIds] = useState<number[]>([]);
  const [reason, setReason] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());

  const paidLines = useMemo(
    () => (run?.lines ?? []).filter((l) => l.standaloneReceipt != null),
    [run?.lines],
  );

  const initContextRef = useRef({ isOwner, paidLines });
  initContextRef.current = { isOwner, paidLines };

  const runId = run?.id ?? null;
  useEffect(() => {
    if (!open) return;
    const ctx = initContextRef.current;
    setRail(createInitialEmployeePaymentRailValue(ctx.isOwner));
    setBranchId("");
    setReason("");
    setRequestKey(crypto.randomUUID());
    setSelectedLineIds(ctx.paidLines.map((l) => Number(l.id)));
  }, [open, runId]);

  const isDrawerMode =
    rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER";

  useEffect(() => {
    if (!open || !isDrawerMode || branchId) return;
    const fallback =
      defaultBranchId ??
      paidLines.find((l) => l.branchId != null)?.branchId ??
      branchesQ.data?.[0]?.id ??
      null;
    if (fallback != null) setBranchId(String(fallback));
  }, [open, isDrawerMode, branchId, defaultBranchId, paidLines, branchesQ.data]);

  const selectedSet = useMemo(() => new Set(selectedLineIds), [selectedLineIds]);
  const selectedLines = useMemo(
    () => paidLines.filter((l) => selectedSet.has(Number(l.id))),
    [paidLines, selectedSet],
  );
  const totalSelected = useMemo(
    () =>
      round2(
        selectedLines.reduce(
          (sum, l) => sum.plus(D(l.standaloneReceipt?.amount ?? l.commissionAmount)),
          D(0),
        ),
      ).toFixed(2),
    [selectedLines],
  );

  const numericBranchId = branchId ? Number(branchId) : null;
  const canSubmit =
    !isPending &&
    selectedLines.length > 0 &&
    reason.trim().length >= 3 &&
    isEmployeePaymentRailValid(rail) &&
    (!isDrawerMode || (numericBranchId != null && numericBranchId > 0));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>عكس الصرف المستقل للعمولات — {run?.period ?? ""}</DialogTitle>
          <DialogDescription>
            ينشئ سندات قبض استرداد تعويضية (IN) وقيود عكس محاسبية متوازنة دون مسح السندات الأصلية، ويحرّر البنود المعكوسة لإعادة الصرف أو إعادة فتح التشغيلة.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-1 overflow-y-auto pe-1">
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs flex items-center justify-between">
            <span className="text-muted-foreground">
              المحدّد للعكس ({selectedLines.length} من {paidLines.length} سند):
            </span>
            <span className="font-bold tabular-nums text-money-negative" dir="ltr">
              {iqd(totalSelected)} د.ع
            </span>
          </div>

          <div className="rounded-lg border p-2 max-h-36 overflow-y-auto divide-y">
            {paidLines.map((l) => {
              const id = Number(l.id);
              const checked = selectedSet.has(id);
              return (
                <label
                  key={id}
                  className="flex items-center justify-between gap-2 py-1.5 px-1 text-xs cursor-pointer hover:bg-muted/30 rounded"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      className="sr-only"
                      checked={checked}
                      onChange={() =>
                        setSelectedLineIds((prev) =>
                          prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
                        )
                      }
                    />
                    {checked ? (
                      <CheckSquare className="size-4 text-primary shrink-0" aria-hidden />
                    ) : (
                      <Square className="size-4 text-muted-foreground shrink-0" aria-hidden />
                    )}
                    <span className="truncate font-medium">{l.employeeName}</span>
                    <span className="font-mono text-2xs text-muted-foreground" dir="ltr">
                      {l.standaloneReceipt?.voucherNumber ?? `#${l.standaloneReceipt?.receiptId}`}
                    </span>
                  </span>
                  <span className="tabular-nums font-semibold shrink-0" dir="ltr">
                    {iqd(l.standaloneReceipt?.amount ?? l.commissionAmount)}
                  </span>
                </label>
              );
            })}
          </div>

          <div className="space-y-1">
            <Label htmlFor="comm-rev-branch">فرع الاسترداد</Label>
            <AppSelect
              id="comm-rev-branch"
              value={branchId}
              onValueChange={setBranchId}
              aria-label="فرع الاسترداد"
            >
              {!isDrawerMode && <option value="">حسب فرع السند الأصلي (تلقائي)</option>}
              {isDrawerMode && <option value="">اختر فرع الوردية…</option>}
              {(branchesQ.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </div>

          <EmployeePaymentRailFields
            idPrefix="comm-rev-rail"
            direction="IN"
            branchId={numericBranchId}
            amount={totalSelected}
            isOwner={isOwner}
            value={rail}
            onChange={setRail}
            disabled={isPending}
          />

          <div className="space-y-1">
            <Label htmlFor="comm-rev-reason">سبب عكس الصرف (إلزامي)</Label>
            <Input
              id="comm-rev-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={255}
              placeholder="مثال: تصحيح مبلغ العمولة أو إعادة احتساب الكشف…"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            إلغاء
          </Button>
          <Button
            variant="destructive"
            disabled={!canSubmit}
            onClick={() => {
              if (!run) return;
              const lineIdsPayload =
                selectedLines.length < paidLines.length
                  ? selectedLines.map((l) => Number(l.id))
                  : undefined;
              onSubmit({
                runId: Number(run.id),
                lineIds: lineIdsPayload,
                branchId: numericBranchId,
                paymentMethod: rail.paymentMethod,
                cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                shiftId:
                  rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
                    ? rail.shiftId
                    : null,
                referenceNumber: rail.referenceNumber.trim() || null,
                cardLastFour:
                  rail.paymentMethod === "CARD" && rail.cardLastFour.trim()
                    ? rail.cardLastFour.trim()
                    : null,
                reason: reason.trim(),
                clientRequestId: requestKey,
              });
            }}
          >
            <Undo2 className="size-4" />{" "}
            {isPending ? "جارٍ العكس…" : "تأكيد عكس الصرف المستقل"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
