// تقرير «مطابقة إقفال اليوم للنقد» بطبقتين منفصلتين:
//   ١) موضع النقد النهائي التراكمي حسب مكانه. ٢) حركة اليوم التي تفسّر تغيّر ذلك الموضع.
// لا تُجمع حركة اليوم أو وردية أُغلقت ونُقلت للخزينة مرةً ثانية مع رصيد الخزينة.
import { shiftTypeLabel } from "@/lib/labels";
import { DataTable } from "@/components/data-table/DataTable";
import { keepPreviousData } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, AlertTriangle, Wallet, Building2, Clock, ArrowLeftRight, ChevronLeft, ChevronRight, Receipt, Vault, LockKeyhole, RotateCcw } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LoadingState, ErrorState } from "@/components/PageState";
import { fmtAr, formatIqd } from "@/lib/money";
import { fmtBaghdadDateTime, fmtDate } from "@/lib/date";
import { formatCarryoverShiftBadge } from "@shared/shiftCarryover";
import { exportSheets } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDayCloseThermal } from "@/lib/printing/thermalAdminReceipts";

import { selectCls } from "@/lib/ui/formStyles";
import { CashCounter } from "@/components/CashCounter";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/lib/notify";
import { newClientRequestId } from "@/lib/countQueue";
import { D } from "@/lib/money";
import { Link } from "wouter";
import { moduleAccessAllowed } from "@shared/permissions";
import { treasuryOperationAllowed } from "@/lib/treasuryOperationAccess";
import { MissedDailyCountExceptionPanel } from "@/components/cash/MissedDailyCountExceptionPanel";
import { DayCloseCellDetailsHover } from "@/components/treasury/DayCloseCellDetailsHover";
import { DirectOperationsPanel } from "@/components/treasury/DirectOperationsPanel";

type DC = RouterOutputs["reports"]["dayCloseReconciliation"];


const NOTE =
  "معادلة المطابقة الحاكمة: النقد المتوقع تحت السيطرة = رصيد الخزينة الدفتري التراكمي + نقد الأدراج المفتوحة + النقد بالعهدة في الطريق. " +
  "عند الإقفال النهائي يجب أن تكون الورديات والعهد مغلقة، فيساوي النقد المعدود فعلياً الرقم النهائي المتوقع، والفرق = المعدود − المتوقع. " +
  "جدول الورديات وحركات اليوم يفسّر الحركة فقط، وليس رصيداً نهائياً يُجمع مرة ثانية مع الخزينة.";

/** تاريخ اليوم YYYY-MM-DD (UTC) — قيمة ابتدائية لمنتقي التاريخ. */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** تسمية عربية لنوع الوردية (درجٌ مستقلّ لكل نوع: تجزئة / استقبال / خدمات طباعة). */

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

function DirectMovementsCard({ dm }: { dm: NonNullable<DC["directMovements"]> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Card className="border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)]/50">
        <CardContent className="flex items-center justify-between p-4 text-sm">
          <div className="flex items-center gap-2">
            <span className="text-[var(--sem-info)] font-semibold">
              يوجد {dm.count} حركة نقدية مباشرة (خارج الأدراج) بصافي:
            </span>
            <span className="font-bold tabular-nums" dir="ltr">{fmtAr(dm.net)} د.ع</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>التفاصيل</Button>
        </CardContent>
      </Card>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>العمليات والتدفقات النقدية المباشرة (خارج أدراج الورديات)</DialogTitle>
          </DialogHeader>
          <div className="p-4 space-y-4">
            <div className="text-sm text-muted-foreground">
              {dm.count} عمليات
            </div>
            <div className="border rounded-md">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>الوقت</TableHead>
                    <TableHead>الموظف</TableHead>
                    <TableHead>النوع</TableHead>
                    <TableHead>البيان</TableHead>
                    <TableHead className="text-left">المبلغ</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {dm.details.map((d) => (
                    <TableRow key={d.id}>
                      <TableCell className="tabular-nums" dir="ltr">{fmtBaghdadDateTime(d.time)}</TableCell>
                      <TableCell>{d.userName}</TableCell>
                      <TableCell>
                        {d.direction === "IN" ? (
                          <span className="text-money-positive bg-[var(--sem-pos-bg)] px-2 py-0.5 rounded text-xs">مقبوضات</span>
                        ) : (
                          <span className="text-money-negative bg-[var(--sem-neg-bg)] px-2 py-0.5 rounded text-xs">مدفوعات</span>
                        )}
                      </TableCell>
                      <TableCell>{d.description}</TableCell>
                      <TableCell className="text-left font-semibold tabular-nums" dir="ltr">{fmtAr(d.amount)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default function DayCloseReport() {
  const [date, setDate] = useState<string>(todayUtc);
  const [branchId, setBranchId] = useState<number | "">("");
  const [treasuryBreakdown, setTreasuryBreakdown] = useState<Record<number, number>>({});
  const [treasuryCounted, setTreasuryCounted] = useState("0.00");
  const [treasuryNotes, setTreasuryNotes] = useState("");
  const [countRequestId, setCountRequestId] = useState(newClientRequestId);
  const [closeRequestId, setCloseRequestId] = useState(newClientRequestId);
  const [reopenRequestId, setReopenRequestId] = useState(newClientRequestId);
  const [reopenReason, setReopenReason] = useState("");
  const branches = trpc.branches.list.useQuery();
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();

  const scopedFilterBranchId = resolveScopedBranchFilter(me.data, branchId);
  const q = trpc.reports.dayCloseReconciliation.useQuery(
    {
      date,
      branchId: scopedFilterBranchId,
    },
    {
      enabled: treasuryOperationAllowed(me.data, "reports.dayCloseReconciliation", true),
      placeholderData: keepPreviousData,
    },
  );
  const dc: DC | undefined = q.data;
  const effectiveBranchId: number | "" = dc?.branchId ?? scopedFilterBranchId ?? "";
  const dailyQ = trpc.treasury.dailyCashReconciliation.useQuery(
    { branchId: Number(effectiveBranchId || 0), businessDate: date },
    { enabled: effectiveBranchId !== "" && treasuryOperationAllowed(me.data, "treasury.dailyCashReconciliation", true) },
  );
  trpc.treasury.missedDailyCount.context.useQuery(
    { branchId: Number(effectiveBranchId || 0), businessDate: date },
    {
      enabled:
        effectiveBranchId !== "" &&
        date < todayUtc() &&
        treasuryOperationAllowed(me.data, "treasury.missedDailyCount.context", true),
    },
  );
  const userRole = me.data?.role ?? "";
  const canManageDaily = moduleAccessAllowed(
    userRole,
    (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)
      ?.permissionsOverride ?? null,
    "treasury",
    "FULL",
    ["manager", "accountant"],
  );
  useEffect(() => {
    setTreasuryBreakdown({});
    setTreasuryCounted("0.00");
    setTreasuryNotes("");
    setCountRequestId(newClientRequestId());
    setCloseRequestId(newClientRequestId());
    setReopenRequestId(newClientRequestId());
    setReopenReason("");
  }, [effectiveBranchId, date]);
  const recordDailyM = trpc.treasury.recordDailyTreasuryCount.useMutation({
    onSuccess: (result) => {
      if (result.status === "MATCHED") notify.ok("سُجّل جرد الخزينة", "الرصيد الفعلي مطابق لرصيد النظام.");
      else notify.warn(`فرق خزينة ${fmtAr(result.variance)} د.ع`, "حُفظ الجرد ولم تُنشأ أي حركة مالية. صحّح المصدر ثم أعد العد.");
      setCountRequestId(newClientRequestId());
      void utils.treasury.dailyCashReconciliation.invalidate();
      void utils.reports.dayCloseReconciliation.invalidate();
    },
    onError: (error) => notify.err(error),
  });
  const closeDailyM = trpc.treasury.closeDailyCashReconciliation.useMutation({
    onSuccess: () => {
      notify.ok("أُغلقت المطابقة اليومية", "حُفظت شهادة الجرد والأدلة المحاسبية.");
      setCloseRequestId(newClientRequestId());
      void utils.treasury.dailyCashReconciliation.invalidate();
    },
    onError: (error) => notify.err(error),
  });
  const reopenDailyM = trpc.treasury.reopenDailyCashReconciliation.useMutation({
    onSuccess: () => {
      notify.ok("أُعيد فتح المطابقة", "يلزم جرد جديد قبل الإقفال مرة أخرى.");
      setReopenRequestId(newClientRequestId());
      setReopenReason("");
      void utils.treasury.dailyCashReconciliation.invalidate();
    },
    onError: (error) => notify.err(error),
  });

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, effectiveBranchId, "كل الفروع");

  const driftTone = (drift: string | null): "positive" | "negative" | "warning" | "default" => {
    if (drift == null) return "default";
    const n = Number(drift);
    if (n === 0) return "positive";
    return n > 0 ? "warning" : "negative";
  };

  const daily = dailyQ.data;
  const reportPlaceholderOrStale = q.isPlaceholderData;
  const dailyEvidenceUnavailable =
    effectiveBranchId !== "" &&
    (dailyQ.isFetching || dailyQ.isError || dailyQ.data == null);
  const saved = daily?.reconciliation;
  const position = dc?.cashPosition;
  const reconciliationStale = daily?.blockers.some((blocker) => blocker.code === "STALE_EVIDENCE") ?? false;
  const finalCountUsable = Boolean(position?.isReadyForFinalCount && !reconciliationStale && saved?.status !== "REOPENED" && saved?.countedTreasuryCash != null);
  const finalVariance = finalCountUsable && position && saved
    ? D(saved.countedTreasuryCash).minus(position.expectedCashOnHand).toFixed(2)
    : null;
  const kpis: KpiItem[] = dc
    ? position
      ? [
          { label: "الرقم النهائي المتوقع", value: fmtAr(position.expectedCashOnHand), tone: "info", hint: "الخزينة + الأدراج المفتوحة + النقد بالطريق" },
          { label: "المعدود الفعلي النهائي", value: finalCountUsable ? fmtAr(saved!.countedTreasuryCash) : "—", tone: "default", hint: finalCountUsable ? "جرد الخزينة بعد تصفية المواقع الوسيطة" : "لا يصبح نهائياً قبل إغلاق الورديات والعهد" },
          { label: "فرق المطابقة النهائي", value: finalVariance == null ? "—" : fmtAr(finalVariance), tone: driftTone(finalVariance), hint: finalVariance == null ? "بانتظار استيفاء شروط الإقفال" : D(finalVariance).isZero() ? "مطابقة تامة" : "فائض أو عجز يحتاج معالجة" },
          { label: "رصيد الخزينة المتوقع", value: fmtAr(position.expectedTreasuryCash), tone: "default", hint: "الرصيد التراكمي المثبت في دفتر الخزينة" },
          { label: "نقد خارج الخزينة", value: fmtAr(D(position.expectedDrawersCash).plus(position.cashInTransit).toString()), tone: "default", hint: "نقد في الأدراج + عهد نقدية بالطريق" },
        ]
      : [
          { label: "المتوقَّع في الورديات", value: fmtAr(dc.totals.shiftExpected), tone: "info", hint: "حركة الوردية وليست رصيد الخزينة النهائي" },
          { label: "المعدود عند الإغلاق", value: fmtAr(dc.totals.counted), tone: "default", hint: `${dc.totals.closedCount} وردية مغلقة` },
          { label: "فرق الورديات", value: fmtAr(dc.totals.drift), tone: driftTone(dc.totals.drift), hint: "التقرير النهائي محجوب حتى اكتمال الأدلة" },
        ]
    : [];
  const dailyPanel = effectiveBranchId === "" ? (
    <Card>
      <CardContent className="p-5 text-sm text-muted-foreground">
        اختر فرعاً محدداً لعرض رصيد الخزينة الفعلي وتسجيل جرد اليوم. «كل الفروع» متاح لتقرير الورديات فقط.
      </CardContent>
    </Card>
  ) : dailyQ.isLoading ? (
    <Card><CardContent className="p-5"><LoadingState /></CardContent></Card>
  ) : dailyQ.isError ? (
    <Card><CardContent className="p-5"><ErrorState message="تعذّر تحميل مطابقة الخزينة؛ لم يُفترض رصيد صفري." onRetry={() => void dailyQ.refetch()} /></CardContent></Card>
  ) : (
    <Card className={saved?.status === "CLOSED" ? "border-[var(--sem-pos)]/40" : saved && !D(saved.variance).isZero() ? "border-[var(--sem-neg)]/40" : undefined}>
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 font-bold"><Vault aria-hidden className="size-4" /> جرد الخزينة الفعلي</div>
            <p className="mt-1 text-xs text-muted-foreground">الجرد إثبات مادي فقط؛ لا ينشئ سند تسوية ولا يغيّر الرصيد الدفتري.</p>
          </div>
          <div className="text-left">
            <p className="text-xs text-muted-foreground">رصيد النظام</p>
            <p className="text-xl font-bold tabular-nums" dir="ltr">{fmtAr(daily?.expectedTreasuryCash ?? "0")}</p>
          </div>
        </div>

        {(daily?.blockers.length ?? 0) > 0 && (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/5 p-3 text-xs">
            <p className="mb-1 font-bold">عوائق المطابقة</p>
            <ul className="list-disc space-y-1 pr-5">
              {daily?.blockers.map((blocker, index) => (
                <li key={`${blocker.code}-${index}`}>
                  {blocker.message}{blocker.amount ? ` — ${fmtAr(blocker.amount)} د.ع` : ""}
                </li>
              ))}
            </ul>
            {daily?.blockers.some((blocker) => blocker.code === "PENDING_CUSTODY") && (
              <Link href="/treasury?tab=dashboard" className="mt-2 inline-block font-bold text-primary underline">فتح طابور عهد الاستلام</Link>
            )}
          </div>
        )}

        {saved && (
          <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-4">
            <div><p className="text-2xs text-muted-foreground">الحالة</p><p className="font-bold">{saved.status === "CLOSED" ? "مغلقة" : saved.status === "MATCHED" ? "مطابقة" : saved.status === "RESOLVED_WITH_ADJUSTMENT" ? "محلول بسند تصحيح" : saved.status === "VARIANCE_OPEN" ? "فرق مفتوح" : "معاد فتحها"}</p></div>
            <div><p className="text-2xs text-muted-foreground">المعدود فعلياً</p><p className="font-bold tabular-nums" dir="ltr">{fmtAr(saved.countedTreasuryCash)}</p></div>
            <div><p className="text-2xs text-muted-foreground">الفرق</p><p className={`font-bold tabular-nums ${D(saved.variance).isZero() ? "text-money-positive" : "text-money-negative"}`} dir="ltr">{fmtAr(saved.variance)}</p></div>
            <div><p className="text-2xs text-muted-foreground">الإصدار</p><p className="font-bold tabular-nums" dir="ltr">#{saved.version}</p></div>
            {daily?.resolution && (
              <div><p className="text-2xs text-muted-foreground">رقم قضية فرق النقد</p><p className="font-bold tabular-nums" dir="ltr">#{daily.resolution.caseId}</p></div>
            )}
          </div>
        )}

        {daily?.actions.canCount && treasuryOperationAllowed(me.data, "treasury.recordDailyTreasuryCount", canManageDaily) && (
          <div className="space-y-3 border-t pt-4">
            <CashCounter
              value={treasuryBreakdown}
              onChange={(counts, total) => { setTreasuryBreakdown(counts); setTreasuryCounted(total); }}
              disabled={recordDailyM.isPending}
            />
            <Textarea aria-label="ملاحظات الجرد" value={treasuryNotes} onChange={(event) => setTreasuryNotes(event.target.value)} maxLength={500} placeholder="ملاحظات الجرد (اختياري)" />
            <Button
              disabled={recordDailyM.isPending || !countRequestId}
              onClick={() => recordDailyM.mutate({
                branchId: Number(effectiveBranchId),
                businessDate: date,
                countedCash: treasuryCounted,
                countedBreakdown: Object.fromEntries(Object.entries(treasuryBreakdown).map(([key, value]) => [String(key), value])),
                notes: treasuryNotes || null,
                expectedVersion: saved ? Number(saved.version) : 0,
                clientRequestId: countRequestId,
              })}
            >
              {recordDailyM.isPending ? "جارٍ تسجيل الجرد…" : saved ? "إعادة جرد الخزينة" : "تسجيل جرد الخزينة"}
            </Button>
          </div>
        )}

        {daily?.actions.canClose && saved && treasuryOperationAllowed(me.data, "treasury.closeDailyCashReconciliation", canManageDaily) && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
            <p className="text-xs text-muted-foreground">الإقفال يحتاج مستخدماً مختلفاً عن منفّذ الجرد، بلا استثناء للدور.</p>
            <Button
              onClick={() => closeDailyM.mutate({ reconciliationId: Number(saved.id), expectedVersion: Number(saved.version), clientRequestId: closeRequestId })}
              disabled={closeDailyM.isPending}
              className="gap-1.5"
            >
              <LockKeyhole className="size-4" /> {closeDailyM.isPending ? "جارٍ الإقفال…" : "اعتماد وإقفال اليوم"}
            </Button>
          </div>
        )}

        {daily?.actions.canReopen && saved?.status === "CLOSED" && treasuryOperationAllowed(me.data, "treasury.reopenDailyCashReconciliation", canManageDaily) && (
          <div className="space-y-2 border-t pt-4">
            <Textarea aria-label="سبب إعادة الفتح" value={reopenReason} onChange={(event) => setReopenReason(event.target.value)} maxLength={500} placeholder="سبب إعادة الفتح (10 أحرف على الأقل)" />
            <Button
              variant="outline"
              disabled={reopenDailyM.isPending || reopenReason.trim().length < 10 || !reopenRequestId}
              onClick={() => reopenDailyM.mutate({
                reconciliationId: Number(saved.id),
                expectedVersion: Number(saved.version),
                reason: reopenReason.trim(),
                clientRequestId: reopenRequestId,
              })}
              className="gap-1.5"
            >
              <RotateCcw className="size-4" /> إعادة فتح المطابقة
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );

  const missedDailyPanel = effectiveBranchId === "" ? null : (
    <MissedDailyCountExceptionPanel
      branchId={Number(effectiveBranchId)}
      businessDate={date}
      canManage={canManageDaily}
    />
  );

  function onExport() {
    if (!dc || reportPlaceholderOrStale) return;
    if (dc.withheldBlindCountShiftCount > 0) {
      notify.warn("التقرير جزئي", "أكمل العدّ المستقل للعهد النقدية قبل تصدير تقرير الإقفال.");
      return;
    }
    if (!dc.cashPosition) {
      notify.warn("الرقم النهائي محجوب", "عالِج أدلة النقد غير المكتملة أو المتعارضة قبل تصدير تقرير الإقفال.");
      return;
    }
    const exportRowsData = dc.shifts.map((r) => ({
      shiftId: `#${r.shiftId}`,
      branchName: r.branchName ?? "",
      userName: r.userName ?? "",
      shiftType: shiftTypeLabel(r.shiftType),
      status: r.status === "CLOSED" ? "مغلقة" : "مفتوحة",
      opening: r.opening,
      salesCash: r.salesCash,
      collectionsCash: r.collectionsCash,
      otherIn: r.otherIn,
      cashIn: r.cashIn,
      returnsCash: r.returnsCash,
      expensesCash: r.expensesCash,
      otherOut: r.otherOut,
      cashDrops: r.cashDrops,
      operatingOut: r.operatingOut,
      expected: r.expected,
      counted: r.counted ?? "",
      drift: r.drift ?? "",
      handoversCash: r.handoversCash,
      retainedInDrawer: r.retainedInDrawer ?? "",
    }));

    const treasuryRows = [
      {
        recordType: "ملخص المطابقة النهائية",
        time: "",
        actor: "",
        direction: "",
        description: dc.cashPosition.branchCount > 1 ? "الموقف النقدي النهائي لكل الفروع" : "الموقف النقدي النهائي للفرع",
        cashIn: "",
        cashOut: "",
        expected: dc.cashPosition.expectedCashOnHand,
        counted: finalCountUsable ? saved!.countedTreasuryCash : "",
        variance: finalCountUsable ? (finalVariance ?? "") : "",
      },
      ...dc.directMovements.details.map((movement) => ({
        recordType: "حركة نقدية مباشرة",
        time: movement.time,
        actor: movement.userName ?? "",
        direction: movement.direction === "IN" ? "داخل" : "خارج",
        description: movement.description,
        cashIn: movement.direction === "IN" ? movement.amount : "",
        cashOut: movement.direction === "OUT" ? movement.amount : "",
        expected: "",
        counted: "",
        variance: "",
      })),
    ];

    exportSheets(`مطابقة-إقفال-اليوم-${date}-${effectiveBranchId || "الكل"}`, [
      {
        sheetName: "مطابقة الورديات",
        title: "مطابقة نقد أدراج الورديات",
        meta: [
          { label: "التاريخ", value: fmtDate(date) },
          { label: "الفرع", value: branchLabel },
        ],
        rows: exportRowsData,
        columns: [
          { key: "shiftId", header: "الوردية" },
          { key: "branchName", header: "الفرع" },
          { key: "userName", header: "الكاشير" },
          { key: "shiftType", header: "النوع" },
          { key: "status", header: "الحالة" },
          { key: "opening", header: "افتتاحي" },
          { key: "salesCash", header: "مبيعات نقدية" },
          { key: "collectionsCash", header: "تحصيلات" },
          { key: "otherIn", header: "مقبوضات أخرى" },
          { key: "cashIn", header: "إجمالي الداخل" },
          { key: "returnsCash", header: "مرتجعات" },
          { key: "expensesCash", header: "مصروفات/سندات" },
          { key: "otherOut", header: "مصروفات أخرى" },
          { key: "cashDrops", header: "سحب أثناء الوردية" },
          { key: "operatingOut", header: "إجمالي الخارج التشغيلي" },
          { key: "expected", header: "المتوقَّع" },
          { key: "counted", header: "المعدود" },
          { key: "drift", header: "الفرق" },
          { key: "handoversCash", header: "خرج إلى العهدة" },
          { key: "retainedInDrawer", header: "المتبقّي بالدرج" },
        ],
        totalsRow: {
          shiftId: "الإجمالي",
          opening: dc.totals.opening,
          cashIn: dc.totals.shiftCashIn,
          operatingOut: dc.totals.shiftOperatingOut,
          expected: dc.totals.shiftExpected,
          counted: dc.totals.counted,
          drift: dc.totals.drift,
          handoversCash: dc.totals.handoversCash,
          retainedInDrawer: dc.totals.retainedInDrawer,
        },
      },
      {
        sheetName: "الخزينة والمطابقة",
        title: "الخزينة الإدارية والموقف النقدي النهائي",
        meta: [
          { label: "التاريخ", value: fmtDate(date) },
          { label: "الفرع", value: branchLabel },
          { label: "رصيد الخزينة المتوقع", value: formatIqd(dc.cashPosition.expectedTreasuryCash) },
          { label: "النقد الموجود في الأدراج", value: formatIqd(dc.cashPosition.expectedDrawersCash) },
          { label: "النقد بالعهدة في الطريق", value: formatIqd(dc.cashPosition.cashInTransit) },
          { label: "إجمالي المقبوضات المباشرة", value: formatIqd(dc.directOperations.cashIn) },
          { label: "إجمالي المدفوعات المباشرة", value: formatIqd(dc.directOperations.operatingOut) },
          { label: "صافي الحركات المباشرة", value: formatIqd(dc.directOperations.netCash) },
        ],
        rows: treasuryRows,
        columns: [
          { key: "recordType", header: "القسم" },
          { key: "time", header: "الوقت" },
          { key: "actor", header: "الموظف" },
          { key: "direction", header: "الاتجاه" },
          { key: "description", header: "البيان" },
          { key: "cashIn", header: "داخل مباشر" },
          { key: "cashOut", header: "خارج مباشر" },
          { key: "expected", header: "المتوقع النهائي" },
          { key: "counted", header: "المعدود الفعلي" },
          { key: "variance", header: "الفرق" },
        ],
      },
    ]);
  }

  // طباعة A4 — نفس أعمدة الشاشة/التصدير (تفصيل كل وردية)، ولا اقتطاع (اليوم الواحد محدودُ الورديات أصلاً).
  function onPrint() {
    if (!dc || reportPlaceholderOrStale) return;
    if (dc.withheldBlindCountShiftCount > 0) {
      notify.warn("التقرير جزئي", "أكمل العدّ المستقل للعهد النقدية قبل طباعة تقرير الإقفال.");
      return;
    }
    if (!dc.cashPosition) {
      notify.warn("الرقم النهائي محجوب", "عالِج أدلة النقد غير المكتملة أو المتعارضة قبل طباعة تقرير الإقفال.");
      return;
    }
    const printRows = dc.shifts.map((r) => ({
      shiftId: `#${r.shiftId}`,
      branch: r.branchName ?? "—",
      cashier: r.userName ?? "—",
      status: r.status === "CLOSED" ? "مغلقة" : "مفتوحة",
      expected: fmtAr(r.expected),
      counted: r.counted == null ? "—" : fmtAr(r.counted),
      drift: r.drift == null ? "—" : fmtAr(r.drift),
      handovers: fmtAr(r.handoversCash),
    }));

    const opened = printReportDoc({
      title: "مطابقة إقفال اليوم للنقد",
      headerExtra: [
        { label: "التاريخ", value: fmtDate(date) },
        { label: "الفرع", value: branchLabel },
      ],
      note: NOTE,
      orientation: "landscape",
      meta: [
        {
          title: "الموقف النقدي والخزينة",
          fields: [
            { label: "رصيد الخزينة المتوقع", value: formatIqd(dc.cashPosition.expectedTreasuryCash) },
            { label: "النقد الموجود في الأدراج", value: formatIqd(dc.cashPosition.expectedDrawersCash) },
            { label: "النقد بالعهدة في الطريق", value: formatIqd(dc.cashPosition.cashInTransit) },
            { label: "المتوقع النهائي", value: formatIqd(dc.cashPosition.expectedCashOnHand) },
            { label: "المعدود الفعلي", value: finalCountUsable ? formatIqd(saved!.countedTreasuryCash) : "غير متاح" },
            { label: "فرق المطابقة", value: finalCountUsable ? formatIqd(finalVariance!) : "غير متاح" },
          ],
        },
        {
          title: "الحركات النقدية المباشرة",
          fields: [
            { label: "عدد الحركات", value: String(dc.directMovements.count) },
            { label: "إجمالي المقبوضات", value: formatIqd(dc.directOperations.cashIn) },
            { label: "إجمالي المدفوعات", value: formatIqd(dc.directOperations.operatingOut) },
            { label: "الصافي", value: formatIqd(dc.directOperations.netCash) },
            ...dc.directMovements.details.map((movement) => ({
              label: `${movement.direction === "IN" ? "داخل" : "خارج"} · ${movement.userName ?? "غير محدد"} · ${fmtBaghdadDateTime(movement.time)}`,
              value: `${formatIqd(movement.amount)} — ${movement.description}`,
            })),
          ],
        },
      ],
      columns: [
        { key: "shiftId", label: "الوردية" },
        { key: "branch", label: "الفرع" },
        { key: "cashier", label: "الكاشير" },
        { key: "status", label: "الحالة" },
        { key: "expected", label: "المتوقَّع", align: "left" },
        { key: "counted", label: "المعدود", align: "left" },
        { key: "drift", label: "الفرق", align: "left" },
        { key: "handovers", label: "خرج إلى العهدة", align: "left" },
      ],
      rows: printRows,
      emptyText: "لا ورديات في هذا اليوم؛ بيانات الخزينة والمطابقة موضحة في القسم المستقل أعلاه.",
      summary: [
        { label: "متوقع الأدراج", value: formatIqd(dc.totals.shiftExpected) },
        { label: "معدود الورديات عند إغلاقها", value: formatIqd(dc.totals.counted) },
        { label: "فرق الورديات", value: formatIqd(dc.totals.drift), bold: true },
      ],
    });
    if (!opened) notify.warn("حجب نافذة الطباعة", "اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
  }

  // تنقّل سريع ليوم سابق/تالٍ (لا يتجاوز اليوم — نفس سقف منتقي التاريخ أدناه).
  function shiftDay(deltaDays: number) {
    const d = new Date(`${date}T00:00:00Z`);
    if (isNaN(d.getTime())) return;
    d.setUTCDate(d.getUTCDate() + deltaDays);
    const next = d.toISOString().slice(0, 10);
    setDate(next > todayUtc() ? todayUtc() : next);
  }

  return (
    <ReportShell
      title="مطابقة إقفال اليوم للنقد"
      description="مطابقة نقد درج الكاشير لكل وردية: المتوقَّع مقابل المعدود مقابل الفرق — بحبيبة الوردية والفرع."
      note={NOTE}
      kpis={kpis}
      actions={
        dc && dc.cashPosition && !dailyEvidenceUnavailable && !reportPlaceholderOrStale && dc.withheldBlindCountShiftCount === 0 ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void printDayCloseThermal({
                title: "ملخص إقفال اليوم للنقد",
                periodLabel: fmtDate(date),
                branchLabel,
                closingBalance: dc.cashPosition!.expectedCashOnHand,
                totalIn: dc.totals.shiftCashIn,
                totalOut: dc.totals.shiftOperatingOut,
                net: D(dc.totals.shiftCashIn).minus(dc.totals.shiftOperatingOut).toFixed(2),
                shiftsCount: dc.shifts.length,
                totalCounted: finalCountUsable ? saved!.countedTreasuryCash : dc.totals.counted,
                totalVariance: finalCountUsable ? finalVariance : dc.totals.drift,
                extraTotals: [
                  ...(!D(dc.directOperations.netCash).isZero()
                    ? [{ label: "صافي الحركات المباشرة", value: `${fmtAr(dc.directOperations.netCash)} د.ع` }]
                    : []),
                  { label: "رصيد الخزينة التراكمي", value: `${fmtAr(dc.cashPosition!.expectedTreasuryCash)} د.ع` },
                  { label: "النقد بالأدراج المفتوحة", value: `${fmtAr(dc.cashPosition!.expectedDrawersCash)} د.ع` },
                  { label: "النقد بالعهدة بالطريق", value: `${fmtAr(dc.cashPosition!.cashInTransit)} د.ع` },
                ],
                printedBy: me.data?.name ?? null,
              })
                .then((res) => {
                  if (!res.ok) notify.err("حجب نافذة الطباعة", "اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
                })
                .catch((err) => notify.err(err, "تعذّرت طباعة ملخص إقفال اليوم"))
            }
          >
            <Receipt aria-hidden className="size-3.5" /> طباعة حرارية 80مم
          </Button>
        ) : undefined
      }
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!dc || dailyEvidenceUnavailable || !dc.cashPosition || reportPlaceholderOrStale || dc.withheldBlindCountShiftCount > 0}
      printDisabled={!dc || dailyEvidenceUnavailable || !dc.cashPosition || reportPlaceholderOrStale || dc.withheldBlindCountShiftCount > 0}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="dayclose-date" className="text-2xs text-muted-foreground">تاريخ اليوم</label>
            <Input
              id="dayclose-date"
              type="date"
              className={selectCls}
              value={date}
              max={todayUtc()}
              onChange={(e) => setDate(e.target.value || todayUtc())}
            />
          </div>
          {/* تنقّل سريع ليوم سابق/تالٍ. */}
          <div className="flex items-center gap-1">
            <Button variant="outline" size="sm" title="اليوم السابق" aria-label="اليوم السابق" onClick={() => shiftDay(-1)}>
              <ChevronRight aria-hidden className="size-3.5" />
            </Button>
            <Button variant="outline" size="sm" title="اليوم التالي" aria-label="اليوم التالي" disabled={date >= todayUtc()} onClick={() => shiftDay(1)}>
              <ChevronLeft aria-hidden className="size-3.5" />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={String(effectiveBranchId)}
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
              allOptionLabel="كل الفروع"
            />
          </div>
        </div>
      }
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState message="تعذّر تحميل التقرير." onRetry={() => void q.refetch()} />
      ) : !dc ? (
        <LoadingState />
      ) : dc.shifts.length === 0 && dc.directOperations.receiptCount === 0 ? (
        <div className="space-y-4">
          <FailedSectionsWarning sections={dc.failedSections} onRetry={() => void q.refetch()} />
          <PartialBlindCountWarning count={dc.withheldBlindCountShiftCount} />
          {dc.carryoverReferences.length > 0 && <CarryoverReferencesBanner refs={dc.carryoverReferences} />}
          {dc.cashPosition && <ReconciliationHero dc={dc} daily={daily} />}
          {dailyPanel}
          {missedDailyPanel}
          <Card>
            <CardContent className="p-8 text-center text-sm text-muted-foreground">
              لا ورديات أو مقبوضات نقدية في {fmtDate(date)} لـ{branchLabel}.
            </CardContent>
          </Card>
        </div>
      ) : (
        <div className="space-y-4">
          <FailedSectionsWarning sections={dc.failedSections} onRetry={() => void q.refetch()} />
          <PartialBlindCountWarning count={dc.withheldBlindCountShiftCount} />
          <ReconciliationHero dc={dc} daily={daily} />
          {dailyPanel}
          {missedDailyPanel}
          {dc.directOperations.receiptCount > 0 && (
            <DirectOperationsPanel direct={dc.directOperations} />
          )}
          {dc.directMovements && dc.directMovements.count > 0 && (
            <DirectMovementsCard dm={dc.directMovements} />
          )}
          {dc.carryoverReferences.length > 0 && (
            <CarryoverReferencesBanner refs={dc.carryoverReferences} />
          )}
          {dc.shifts.length > 0 ? (
            <ShiftTable dc={dc} />
          ) : (
            <Card>
              <CardContent className="p-6 text-center text-xs text-muted-foreground">
                لا توجد ورديات مغلقة في هذا اليوم. يمكنك العودة لتقارير سابقة أو مراجعة الحركات المباشرة.
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </ReportShell>
  );
}

const FAILED_SECTION_LABELS: Record<string, string> = {
  fundedOpenDrafts: "عربون مسودات الاستقبال المفتوحة",
  manualDiscountsByUser: "الخصومات اليدوية حسب الموظف",
};

function FailedSectionsWarning({ sections, onRetry }: { sections?: string[]; onRetry: () => void }) {
  if (!sections || sections.length === 0) return null;
  const labels = sections.map((s) => FAILED_SECTION_LABELS[s] ?? s).join("، ");
  return (
    <Card className="border-destructive/60 bg-destructive/5">
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
        <div className="flex items-start gap-2">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div>
            <p className="font-bold text-destructive">تعذّر تحميل بعض أقسام تقرير الإقفال (الأرقام المعروضة لتلك الأقسام قد تكون غير مكتملة)</p>
            <p className="mt-1 text-xs text-muted-foreground">الأقسام المتأثرة: {labels}.</p>
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RotateCcw className="ml-1.5 size-3.5" /> إعادة المحاولة
        </Button>
      </CardContent>
    </Card>
  );
}

function PartialBlindCountWarning({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <Card className="border-[var(--sem-warn)]/50">
      <CardContent className="flex items-start gap-2 p-4 text-sm">
        <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-[var(--sem-warn)]" />
        <div>
          <p className="font-bold">تقرير جزئي: حُجبت {count} وردية حتى اكتمال العدّ المستقل للعهدة</p>
          <p className="mt-1 text-xs text-muted-foreground">
            الأرقام الإجمالية لا تمثل اليوم كاملاً. التصدير والطباعة معطّلان لمنع تداول تقرير مالي ناقص.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function CashPositionBox({
  label,
  value,
  emphasized = false,
  negative = false,
}: {
  label: string;
  value: string | null;
  emphasized?: boolean;
  negative?: boolean;
}) {
  return (
    <div className={`flex min-h-14 flex-col justify-center rounded-lg border px-3 py-2 text-center ${emphasized ? "border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)]" : negative ? "border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)]" : "bg-muted/15"}`}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <strong className={`mt-0.5 text-base font-extrabold tabular-nums ${emphasized ? "text-money-positive" : negative ? "text-money-negative" : "text-foreground"}`} dir="ltr">
        {value == null ? "—" : `${fmtAr(value)} د.ع`}
      </strong>
    </div>
  );
}

/** لوحة «المتوقَّع مقابل المعدود مقابل الفرق» — بلونٍ دلاليّ واضح على مجموع اليوم. */
function ReconciliationHero({ dc, daily }: { dc: DC; daily?: RouterOutputs["treasury"]["dailyCashReconciliation"] }) {
  const drift = Number(dc.totals.drift);
  const balanced = dc.driftCount === 0 && dc.totals.counted !== "0.00";
  const driftCls = drift === 0 ? "text-money-positive" : drift > 0 ? "text-stock-low" : "text-money-negative";
  const driftLabel = drift === 0 ? "مطابق" : drift > 0 ? "فائض" : "عجز";
  const hasOpen = dc.totals.openCount > 0;
  const saved = daily?.reconciliation;
  const hasDirect = (dc.directOperations?.receiptCount ?? 0) > 0;
  const position = dc.cashPosition;
  const reconciliationStale = daily?.blockers.some((blocker) => blocker.code === "STALE_EVIDENCE") ?? false;
  const finalCountUsable = Boolean(position?.isReadyForFinalCount && !reconciliationStale && saved?.status !== "REOPENED" && saved?.countedTreasuryCash != null);
  const finalVariance = finalCountUsable && position && saved
    ? D(saved.countedTreasuryCash).minus(position.expectedCashOnHand).toFixed(2)
    : null;
  const finalMatched = finalVariance != null && D(finalVariance).isZero();
  const reconciliationBorderClass = finalVariance != null
    ? finalMatched
      ? "border-[var(--sem-pos)]/40"
      : "border-[var(--sem-neg)]/40"
    : balanced
      ? "border-[var(--sem-pos)]/40"
      : dc.driftCount > 0
        ? "border-[var(--sem-neg)]/40"
        : undefined;
  const positionTitle = position?.branchCount === 1
    ? "الموقف النقدي النهائي للفرع"
    : `الموقف النقدي النهائي لكل الفروع (${position?.branchCount ?? 0})`;

  return (
    <Card className={reconciliationBorderClass}>
      <CardContent className="p-3 space-y-2.5">
        {position && (
          <section className="space-y-2 rounded-md border bg-card p-2.5" aria-label={positionTitle}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xs font-bold">{positionTitle}</h2>
                <span className="text-2xs text-muted-foreground">
                  ({position.isReadyForFinalCount
                    ? reconciliationStale
                      ? "تغيّرت الحركات بعد آخر جرد؛ أعد عدّ الخزينة"
                      : "الورديات والعهد الوسيطة مصفّاة"
                    : "يلزم إغلاق الورديات وتصفية العهد قبل اعتماد الجرد النهائي"})
                </span>
              </div>
              <span className={`rounded border px-2 py-0.5 text-2xs font-bold ${position.isReadyForFinalCount ? "border-[var(--sem-pos)]/40 text-money-positive" : "border-[var(--sem-warn)]/50 text-[var(--sem-warn)]"}`}>
                {position.isReadyForFinalCount ? "مواقع النقد جاهزة للجرد" : "غير جاهز للإقفال النهائي"}
              </span>
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <CashPositionBox label="رصيد الخزينة التراكمي" value={position.expectedTreasuryCash} />
                <CashPositionBox label="النقد في الأدراج" value={position.expectedDrawersCash} />
                <CashPositionBox label="النقد بالطريق" value={position.cashInTransit} />
              </div>
              <div className="grid grid-cols-1 gap-2 border-t border-dashed pt-2 sm:grid-cols-3">
                <CashPositionBox label="الرقم النهائي المتوقع" value={position.expectedCashOnHand} emphasized />
                <CashPositionBox label="النقد المعدود فعلياً" value={finalCountUsable ? saved!.countedTreasuryCash : null} />
                <CashPositionBox label="فرق المطابقة النهائي" value={finalVariance} emphasized={finalMatched} negative={finalVariance != null && !finalMatched} />
              </div>
            </div>
          </section>
        )}

        {/* الورديات المغلقة: معادلة المطابقة الصريحة الدقيقة */}
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold text-muted-foreground">
              {hasOpen ? "مطابقة الورديات المغلقة (المكتملة)" : "مطابقة نقد الأدراج"}
            </span>
            <span className="text-2xs text-muted-foreground">
              {dc.totals.closedCount} وردية مغلقة من أصل {dc.totals.shiftCount}
            </span>
          </div>
          <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_auto_1fr_auto_1fr] rounded-lg bg-muted/20 p-2.5">
            {/* المتوقَّع المغلق */}
            <div className="text-center">
              <p className="text-2xs text-muted-foreground" title="الافتتاحي + المقبوضات − المصروفات">المتوقَّع بالدفتر (الورديات المغلقة)</p>
              <p className="text-xl font-bold tabular-nums text-[var(--sem-info)]" dir="ltr">
                {fmtAr(dc.totals.closedExpected)}
              </p>
            </div>
            <div className="hidden text-muted-foreground sm:block" aria-hidden>
              <ArrowLeftRight className="size-4" />
            </div>
            {/* المعدود */}
            <div className="text-center">
              <p className="text-2xs text-muted-foreground" title="النقد الفعلي المسلّم من الكاشير">المعدود عند الإغلاق</p>
              <p className="text-xl font-bold tabular-nums" dir="ltr">{fmtAr(dc.totals.counted)}</p>
            </div>
            <div className="hidden text-muted-foreground sm:block" aria-hidden>=</div>
            {/* الفرق */}
            <div className="text-center">
              <p className="text-2xs text-muted-foreground">فرق المطابقة ({driftLabel})</p>
              <p className={`inline-flex items-center justify-center gap-1 text-xl font-bold tabular-nums ${driftCls}`} dir="ltr">
                {drift === 0 ? (
                  <CheckCircle2 aria-hidden className="size-4" />
                ) : (
                  <AlertTriangle aria-hidden className="size-4" />
                )}
                {fmtAr(dc.totals.drift)}
              </p>
            </div>
          </div>
        </div>

        {/* التدفقات النقدية المباشرة خارج الأدراج إن وُجدت */}
        {hasDirect && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Wallet className="size-4 text-primary" />
              <span>
                يوجد <strong>{dc.directOperations.receiptCount}</strong> حركة نقدية مباشرة (خارج الأدراج) بصافي:{" "}
                <strong className="text-primary tabular-nums" dir="ltr">{fmtAr(dc.totals.directNetCash)} د.ع</strong>
              </span>
            </div>
            <div className="text-foreground">
              متوقع الأدراج (منفصل عن الخزينة):{" "}
              <strong className="text-money-positive tabular-nums text-sm font-bold" dir="ltr">
                {fmtAr(dc.totals.shiftExpected)} د.ع
              </strong>
            </div>
          </div>
        )}

        {/* الورديات المفتوحة إن وجدت */}
        {hasOpen && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Clock className="size-4 text-primary" />
              <span>
                يوجد <strong>{dc.totals.openCount}</strong> وردية جارية لم تُغلق بعد — النقد الموجود الآن في الأدراج المفتوحة:{" "}
                <strong className="tabular-nums" dir="ltr">{fmtAr(dc.totals.openRunningExpected)} د.ع</strong>
              </span>
            </div>
            <div className="text-foreground">
              إجمالي النقد الموجود الآن في الأدراج:{" "}
              <strong className="text-money-positive tabular-nums text-sm font-bold" dir="ltr">
                {fmtAr(dc.totals.physicalDrawerCash)} د.ع
              </strong>
            </div>
          </div>
        )}

        {/* سطر جسر التسليم (إن وُجد) */}
        {dc.totals.handoversCash !== "0.00" && (
          <p className="mt-3 border-t pt-2 text-center text-xs text-muted-foreground">
            خرج إلى عهدة مستلمين: <span className="font-semibold tabular-nums text-foreground" dir="ltr">{fmtAr(dc.totals.handoversCash)}</span>
            {"  —  "}المتبقّي فعلاً في الأدراج: <span className="font-semibold tabular-nums text-foreground" dir="ltr">{fmtAr(dc.totals.retainedInDrawer)}</span>
          </p>
        )}

        {/* ش٦ — سطرا الاستقبال: عرابين معلّقة (لقطة حاضرة) + الخصم اليدويّ لكل موظف */}
        {dc.receptionExtras.fundedDrafts.count > 0 && (
          <p className="mt-2 border-t pt-2 text-center text-xs text-[var(--sem-warn)]">
            طلبات محفوظة عليها عرابين لم تُثبَّت بعد:{" "}
            <span className="font-bold tabular-nums" dir="ltr">{dc.receptionExtras.fundedDrafts.count}</span>
            {" طلباً بمجموع "}
            <span className="font-bold tabular-nums" dir="ltr">{fmtAr(dc.receptionExtras.fundedDrafts.heldNet)}</span>
            {" د.ع (مال زبائن محتجزٌ بلا فاتورة — لقطة الآن لا اليوم)"}
          </p>
        )}
        {dc.receptionExtras.discountByUser.length > 0 && (
          <div className="mt-2 border-t pt-2 text-center text-xs text-muted-foreground">
            <span className="font-bold">الخصم اليدويّ اليوم لكل موظف: </span>
            {dc.receptionExtras.discountByUser.map((u, i) => (
              <span key={u.userId ?? i} className="mx-1 inline-block whitespace-nowrap">
                {u.userName}: <span className="font-semibold tabular-nums text-foreground" dir="ltr">{fmtAr(u.manualDiscount)}</span>
                {" "}({u.avgRatePct}% من {u.invoiceCount} فاتورة)
              </span>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * أعمدة تفصيل الورديات + ذيل الإجماليات.
 * ⚠️ «الإجمالي (…)» كان `colSpan={2}`؛ الذيلُ لكل عمود فالتسمية على العمود الأوّل.
 */
function useShiftColumns(dc: DC) {
  return useMemo<ColumnDef<DC["shifts"][number], unknown>[]>(() => [
    {
      id: "shift", header: "الوردية",
      accessorFn: (sh) => sh.shiftId,
      cell: ({ row }) => {
        const sh = row.original;
        return (
          <div>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs" dir="ltr">#{sh.shiftId}</span>
              {sh.shiftType !== "RETAIL" && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{shiftTypeLabel(sh.shiftType)}</span>
              )}
              {sh.status === "OPEN" ? (
                <span className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-2xs badge-status-pending">
                  <Clock aria-hidden className="size-2.5" />مفتوحة
                </span>
              ) : null}
              {sh.isCrossDayCarryover && (
                <span
                  title={sh.carryoverLabel ?? "وردية مفتوحة من يوم سابق أُغلقت وسُلّم نقدها في هذا اليوم"}
                  className="inline-flex items-center gap-0.5 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-semibold text-[var(--sem-warn)]"
                >
                  {formatCarryoverShiftBadge(sh.openedAt, sh.closedAt) ?? "وردية مرحّلة من يوم سابق"}
                </span>
              )}
            </div>
            {sh.isCrossDayCarryover && (
              <div className="mt-0.5 text-2xs font-medium text-[var(--sem-warn)]">
                {sh.carryoverLabel ?? "وردية مفتوحة من يوم سابق أُغلقت وسُلّم نقدها في هذا اليوم"}
              </div>
            )}
            <div className="mt-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
              <Building2 aria-hidden className="size-2.5" />
              {sh.branchName ?? "—"}
            </div>
          </div>
        );
      },
      footer: () => `الإجمالي (${dc.totals.shiftCount} وردية · ${dc.balancedCount} مطابقة · ${dc.driftCount} بفرق)`,
      meta: { kind: "text", wrap: true },
    },
    { id: "user", header: "الكاشير", accessorFn: (sh) => sh.userName ?? "—", meta: { kind: "actor" } },
    {
      id: "opening", header: "افتتاحي", accessorFn: (sh) => Number(sh.opening),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="opening">
          <span className="tabular-nums cursor-help border-b border-dotted border-muted-foreground/30 hover:border-foreground transition-colors">
            {fmtAr(row.original.opening)}
          </span>
        </DayCloseCellDetailsHover>
      ),
      footer: () => fmtAr(dc.totals.opening), meta: { kind: "money" },
    },
    {
      id: "cashIn", header: "داخل نقدي", accessorFn: (sh) => Number(sh.cashIn),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="cashIn">
          <span className="text-money-positive font-semibold tabular-nums cursor-help border-b border-dotted border-[var(--sem-pos)]/40 hover:border-[var(--sem-pos)] transition-colors">
            {fmtAr(row.original.cashIn)}
          </span>
        </DayCloseCellDetailsHover>
      ),
      footer: () => <span className="text-money-positive">{fmtAr(dc.totals.shiftCashIn)}</span>, meta: { kind: "money" },
    },
    {
      id: "operatingOut", header: "خارج تشغيلي", accessorFn: (sh) => Number(sh.operatingOut),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="operatingOut">
          <span className="text-money-negative font-semibold tabular-nums cursor-help border-b border-dotted border-destructive/40 hover:border-destructive transition-colors">
            {fmtAr(row.original.operatingOut)}
          </span>
        </DayCloseCellDetailsHover>
      ),
      footer: () => <span className="text-money-negative">{fmtAr(dc.totals.shiftOperatingOut)}</span>, meta: { kind: "money" },
    },
    {
      id: "expected", header: "المتوقَّع", accessorFn: (sh) => Number(sh.expected),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="expected">
          <span className="font-semibold text-[var(--sem-info)] tabular-nums cursor-help border-b border-dotted border-[var(--sem-info)]/40 hover:border-[var(--sem-info)] transition-colors">
            {fmtAr(row.original.expected)}
          </span>
        </DayCloseCellDetailsHover>
      ),
      footer: () => (
        <span className="text-[var(--sem-info)]" title={dc.totals.openCount > 0 ? `المغلقة: ${fmtAr(dc.totals.closedExpected)} · الجارية: ${fmtAr(dc.totals.openRunningExpected)}` : undefined}>
          {fmtAr(dc.totals.shiftExpected)}
        </span>
      ),
      meta: { kind: "money" },
    },
    {
      id: "counted", header: "المعدود", accessorFn: (sh) => (sh.counted == null ? -1 : Number(sh.counted)),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="counted">
          {row.original.counted == null ? (
            <span className="text-xs text-muted-foreground cursor-help border-b border-dotted border-muted-foreground/30">جارية (لم تُغلق)</span>
          ) : (
            <span className="font-semibold tabular-nums cursor-help border-b border-dotted border-muted-foreground/30 hover:border-foreground transition-colors">
              {fmtAr(row.original.counted)}
            </span>
          )}
        </DayCloseCellDetailsHover>
      ),
      footer: () => <span title="المغلقة فقط">{fmtAr(dc.totals.counted)}</span>, meta: { kind: "money" },
    },
    {
      id: "drift", header: "الفرق", accessorFn: (sh) => (sh.drift == null ? 0 : Number(sh.drift)),
      cell: ({ row }) => {
        const sh = row.original;
        const drift = sh.drift == null ? null : Number(sh.drift);
        const cls = drift == null ? "text-muted-foreground" : drift === 0 ? "text-money-positive" : drift > 0 ? "text-stock-low" : "text-money-negative";
        return (
          <DayCloseCellDetailsHover shift={sh} field="drift">
            {sh.drift == null ? (
              <span className="text-2xs text-muted-foreground cursor-help">—</span>
            ) : (
              <span className={`inline-flex items-center justify-end gap-1 font-semibold tabular-nums cursor-help border-b border-dotted border-current/30 hover:border-current transition-colors ${cls}`}>
                {drift === 0 ? <CheckCircle2 aria-hidden className="size-3.5" /> : <AlertTriangle aria-hidden className="size-3.5" />}
                {fmtAr(sh.drift)}
              </span>
            )}
          </DayCloseCellDetailsHover>
        );
      },
      footer: () => {
        const t = Number(dc.totals.drift);
        const cls = t === 0 ? "text-money-positive" : t > 0 ? "text-stock-low" : "text-money-negative";
        return <span className={cls}>{fmtAr(dc.totals.drift)}</span>;
      },
      meta: { kind: "money" },
    },
    {
      id: "handoversCash", header: "خرج إلى العهدة", accessorFn: (sh) => Number(sh.handoversCash),
      cell: ({ row }) => (
        <DayCloseCellDetailsHover shift={row.original} field="handoversCash">
          <span className="text-muted-foreground tabular-nums cursor-help border-b border-dotted border-muted-foreground/30 hover:border-foreground transition-colors">
            {row.original.handoversCash === "0.00" ? "—" : fmtAr(row.original.handoversCash)}
          </span>
        </DayCloseCellDetailsHover>
      ),
      footer: () => <span className="text-muted-foreground">{fmtAr(dc.totals.handoversCash)}</span>, meta: { kind: "money" },
    },
  ], [dc]);
}

/** إحالات مرجعية غير مزدوجة الحساب للورديات التي بقيت مفتوحة وأُغلقت في يوم لاحق. */
function CarryoverReferencesBanner({ refs }: { refs: DC["carryoverReferences"] }) {
  if (!refs || refs.length === 0) return null;
  return (
    <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]">
      <CardContent className="space-y-2 p-3.5 text-xs">
        <div className="flex items-center gap-2 font-bold text-[var(--sem-warn)]">
          <Clock aria-hidden className="size-4 shrink-0" />
          <span>إحالة مرجعية لورديات عابرة للأيام (تُطابق مالياً في يوم إغلاقها وتسليم نقدها الفعلي دون ازدواج)</span>
        </div>
        <ul className="space-y-1 pr-5 list-disc text-foreground">
          {refs.map((ref) => (
            <li key={ref.shiftId}>
              <span className="font-mono font-semibold" dir="ltr">#{ref.shiftId}</span>{" "}
              ({ref.userName ?? "موظف"}{ref.branchName ? ` · ${ref.branchName}` : ""} — فُتحت {fmtBaghdadDateTime(ref.openedAt)}):{" "}
              <strong className="text-[var(--sem-warn)]">{ref.label}</strong>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** جدول تفصيل الورديات. */
function ShiftTable({ dc }: { dc: DC }) {
  const shiftColumns = useShiftColumns(dc);
  const carryoverInCount = dc.shifts.filter((s) => s.isCrossDayCarryover).length;
  return (
    <Card>
      <CardContent className="p-0">
        {carryoverInCount > 0 && (
          <div className="border-b border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--sem-warn)] flex items-center gap-2">
            <Clock aria-hidden className="size-3.5 shrink-0" />
            <span>
              يتضمن الجدول ({carryoverInCount}) وردية مفتوحة من يوم سابق أُغلقت وسُلّم نقدها في هذا اليوم لتتطابق مع النقد الداخل فعلياً للخزينة.
            </span>
          </div>
        )}
        <DataTable
          columns={shiftColumns}
          data={dc.shifts}
          searchable={false}
          emptyText="لا ورديات في هذا اليوم."
        />
        {dc.totals.openCount > 0 && (
          <div className="border-t bg-muted/10 p-3 text-xs text-muted-foreground flex flex-wrap items-center justify-between gap-2">
            <span>
              يوجد <strong className="text-foreground">{dc.totals.openCount}</strong> وردية جارية مفتوحة برصيد متوقع:{" "}
              <strong className="text-foreground tabular-nums" dir="ltr">{fmtAr(dc.totals.openRunningExpected)} د.ع</strong> لم تُعد بعد.
            </span>
            <span>
              النقد الموجود الآن بالأدراج (المفتوحة + المتبقّي من المغلقة):{" "}
              <strong className="text-money-positive tabular-nums" dir="ltr">{fmtAr(dc.totals.physicalDrawerCash)} د.ع</strong>
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
