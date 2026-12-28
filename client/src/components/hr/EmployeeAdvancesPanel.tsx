import { useMemo, useState } from "react";
import { CalendarClock, Check, HandCoins, Printer, Receipt, ShieldAlert, Wallet, X } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AdvanceDisburseDialog, type AdvanceDisburseTarget } from "@/components/hr/AdvanceDisburseDialog";
import { AdvanceWorkflowStepper } from "@/components/hr/AdvanceWorkflowStepper";
import { DeferLoanInstallmentDialog, type DeferLoanInstallmentTarget } from "@/components/hr/DeferLoanInstallmentDialog";
import { ShortageAdvanceWaiverDialog, isSystemShortageAdvance, type ShortageAdvanceWaiverTarget } from "@/components/hr/ShortageAdvanceWaiverDialog";
import { summarizeEmployeeAdvances } from "@/pages/EmployeeAdvances";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type AdvanceRow = RouterOutputs["payroll"]["advancesList"][number];

const STATUS_LABEL: Record<string, string> = {
  ACTIVE: "نشطة",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  APPROVED: "معتمدة ولم تُصرف",
  REJECTED: "مرفوضة",
  EXPIRED: "منتهية الشهر",
  LEGACY_UNCLASSIFIED: "تاريخية غير مصنفة",
  SETTLED: "مسوّاة",
  CANCELLED: "ملغاة",
};

const STATUS_CLS: Record<string, string> = {
  ACTIVE: "badge-status-pending",
  PENDING_APPROVAL: "badge-stock-low",
  APPROVED: "badge-status-pending",
  REJECTED: "bg-destructive/10 text-destructive",
  EXPIRED: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  LEGACY_UNCLASSIFIED: "bg-muted text-muted-foreground",
  SETTLED: "badge-status-active",
  CANCELLED: "bg-muted text-muted-foreground",
};

function deductionMonthSummary(row: AdvanceRow): string {
  if (!row.financiallyDisbursed) {
    return row.payrollPeriod ? `طلب شهر ${row.payrollPeriod} — لم يُصرف` : "طلب لم يُصرف";
  }
  if (row.sourceType === "INSTALLMENT_LOAN") {
    const base = `قرض (${row.installmentsCount ?? "—"} قسط · ${iqd(row.monthlyDeduction ?? 0)}/شهر)`;
    return row.deferredForPeriod ? `${base} · مؤجّل لـ ${row.deferredForPeriod}` : base;
  }
  if (row.sourceType === "OTHER_DEDUCTION") {
    return row.monthlyDeduction != null ? `ذمة أخرى (${iqd(row.monthlyDeduction)}/شهر)` : "ذمة أخرى";
  }
  if (row.sourceType === "LEGACY_UNCLASSIFIED") {
    return "تاريخية غير مصنفة";
  }
  return row.payrollPeriod ? `شهر الخصم ${row.payrollPeriod}` : "سلفة راتبية";
}

export interface EmployeeAdvancesPanelProps {
  employeeId: number;
  employeeName?: string | null;
  branchId?: number | null;
  isOwner: boolean;
  onChanged?: () => Promise<void> | void;
}

export function EmployeeAdvancesPanel({
  employeeId,
  employeeName,
  isOwner,
  onChanged,
}: EmployeeAdvancesPanelProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branchesQ = trpc.branches.list.useQuery(undefined, {
    enabled: can("branches.list"),
  });
  const branchMap = useMemo(
    () => new Map((branchesQ.data ?? []).map((b) => [Number(b.id), String(b.name)])),
    [branchesQ.data],
  );
  const printVoucher = useSafeHrVoucherPrinter(can, branchMap);

  const [statusFilter, setStatusFilter] = useState<string>("");
  const [periodFilter, setPeriodFilter] = useState<string>("");
  const [disburseTarget, setDisburseTarget] = useState<AdvanceDisburseTarget | null>(null);
  const [deferTarget, setDeferTarget] = useState<DeferLoanInstallmentTarget | null>(null);
  const [waiverTarget, setWaiverTarget] = useState<ShortageAdvanceWaiverTarget | null>(null);

  const ignorePeriod = statusFilter === "LEGACY_UNCLASSIFIED" || statusFilter === "EXPIRED";
  const listQ = trpc.payroll.advancesList.useQuery(
    {
      employeeId,
      status: (statusFilter || undefined) as
        | "ACTIVE"
        | "PENDING_APPROVAL"
        | "APPROVED"
        | "REJECTED"
        | "EXPIRED"
        | "LEGACY_UNCLASSIFIED"
        | "SETTLED"
        | "CANCELLED"
        | undefined,
      period: ignorePeriod ? undefined : periodFilter || undefined,
    },
    { enabled: can("payroll.advancesList") && Number.isFinite(employeeId) },
  );

  const rows = listQ.data ?? [];
  const summary = useMemo(() => summarizeEmployeeAdvances(rows), [rows]);

  const refresh = async () => {
    await Promise.all([
      utils.payroll.advancesList.invalidate(),
      utils.payroll.advanceBalance.invalidate({ employeeId }),
    ]);
    await onChanged?.();
  };

  const cancelAdvanceM = trpc.payroll.advanceCancel.useMutation({
    onSuccess: async (res) => {
      notify.ok(res.voucherNotice);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const cancelRequestM = trpc.hrEnterprise.loans.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب السلفة غير المصروف دون أثر مالي");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const reviewRequestM = trpc.hrEnterprise.loans.review.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.status === "APPROVED"
          ? "تم اعتماد طلب السلفة؛ جاهز للصرف من الدرج أو الخزينة"
          : "تم رفض طلب السلفة",
      );
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const handlePrintStatement = () => {
    printReportDoc({
      title: `كشف سلف وقروض الموظف — ${employeeName || `EMP-${employeeId}`}`,
      orientation: "landscape",
      headerExtra: [
        { label: "الموظف", value: employeeName || `موظف #${employeeId}` },
        { label: "الفترة", value: periodFilter || "كل الأشهر" },
        { label: "الحالة", value: statusFilter ? (STATUS_LABEL[statusFilter] ?? statusFilter) : "الكل" },
        { label: "عدد السجلات", value: String(rows.length) },
      ],
      columns: [
        { key: "voucher", label: "رقم السند" },
        { key: "date", label: "التاريخ" },
        { key: "deduction", label: "التصنيف / شهر الخصم" },
        { key: "amount", label: "المبلغ", align: "left" },
        { key: "remaining", label: "المتبقي", align: "left" },
        { key: "status", label: "الحالة" },
        { key: "note", label: "ملاحظات" },
      ],
      rows: rows.map((r) => ({
        voucher: r.voucherNumber ?? "—",
        date: fmtDate(r.grantedAt),
        deduction: deductionMonthSummary(r),
        amount: `${iqd(r.amount)} د.ع`,
        remaining: r.financiallyDisbursed ? `${iqd(r.remaining)} د.ع` : "لم يُصرف",
        status: STATUS_LABEL[r.status] ?? r.status,
        note: r.note ?? "—",
      })),
      summary: [
        { label: "إجمالي المصروف فعلياً", value: `${iqd(summary.disbursed.amount)} د.ع` },
        { label: "المسوّى من المصروف", value: `${iqd(summary.settled.amount)} د.ع` },
        { label: "الرصيد القائم بذمة الموظف", value: `${iqd(summary.outstanding.amount)} د.ع`, bold: true, large: true },
      ],
      tafqit: D(summary.outstanding.amount).gt(0)
        ? formatArabicMoneyWords(summary.outstanding.amount)
        : null,
      signatures: [{ label: "الموارد البشرية / المحاسب" }, { label: "توقيع الموظف" }],
    });
  };

  if (!can("payroll.advancesList")) return null;

  return (
    <Card>
      <CardHeader className="py-3 px-3.5 flex flex-row flex-wrap items-center justify-between gap-2">
        <div>
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <HandCoins aria-hidden className="size-4 text-primary" />
            سجل السلف والقروض للموظف
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-0.5">
            جميع طلبات السلف، القروض المقسّطة، أرقام سندات الصرف، وأشهر الاستقطاع.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="month"
            dir="ltr"
            aria-label="تصفية سلف الموظف حسب الشهر"
            className="h-8 w-36 text-xs"
            value={ignorePeriod ? "" : periodFilter}
            disabled={ignorePeriod}
            onChange={(e) => setPeriodFilter(e.target.value)}
          />
          <AppSelect
            aria-label="تصفية سلف الموظف حسب الحالة"
            className="h-8 text-xs w-36"
            value={statusFilter}
            onValueChange={setStatusFilter}
          >
            <option value="">كل الحالات</option>
            <option value="ACTIVE">نشطة</option>
            <option value="PENDING_APPROVAL">بانتظار الاعتماد</option>
            <option value="APPROVED">معتمدة ولم تُصرف</option>
            <option value="SETTLED">مسوّاة</option>
            <option value="REJECTED">مرفوضة</option>
            <option value="EXPIRED">منتهية الشهر</option>
            <option value="CANCELLED">ملغاة</option>
            <option value="LEGACY_UNCLASSIFIED">تاريخية غير مصنفة</option>
          </AppSelect>
          {(statusFilter || periodFilter) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-xs"
              onClick={() => {
                setStatusFilter("");
                setPeriodFilter("");
              }}
            >
              <X aria-hidden className="size-3.5" /> مسح
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1 text-xs"
            disabled={rows.length === 0}
            onClick={handlePrintStatement}
          >
            <Printer aria-hidden className="size-3.5" /> طباعة كشف السلف
          </Button>
        </div>
      </CardHeader>

      <CardContent className="px-3.5 pb-3.5 pt-0 space-y-2.5">
        {!listQ.isLoading && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border/80 bg-muted/25 px-3 py-1.5 text-xs">
            {(
              [
                { key: "requestedUndisbursed", label: "طلبات لم تُصرف" },
                { key: "disbursed", label: "مصروف فعلياً" },
                { key: "settled", label: "مُسوّى" },
                { key: "outstanding", label: "رصيد قائم" },
                ...(summary.legacyReview.count > 0
                  ? [{ key: "legacyReview" as const, label: "تاريخي للمراجعة" }]
                  : []),
              ] as const
            ).map((item, idx) => {
              const bucket = summary[item.key];
              return (
                <div key={item.key} className="flex items-center gap-1.5">
                  {idx > 0 && <span className="text-border me-1" aria-hidden>|</span>}
                  <span className="text-muted-foreground">{item.label}:</span>
                  <bdi
                    dir="ltr"
                    className={`font-extrabold tabular-nums ${
                      item.key === "outstanding" && D(bucket.amount).gt(0)
                        ? "text-money-negative"
                        : "text-foreground"
                    }`}
                  >
                    {iqd(bucket.amount)}
                  </bdi>
                  <span className="text-muted-foreground">د.ع</span>
                  <span className="rounded bg-background/80 px-1.5 py-0.5 text-2xs font-semibold tabular-nums text-muted-foreground border border-border/60">
                    {bucket.count}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {listQ.isError && (
          <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
            تعذّر تحميل سجل السلف والقروض: {listQ.error.message}
          </p>
        )}

        {listQ.isLoading ? (
          <div className="p-6 text-center text-xs text-muted-foreground">{ACTION_LABELS.loading}</div>
        ) : rows.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted-foreground">
            لا توجد سلف أو قروض مسجّلة لهذا الموظف ضمن التصفية الحالية.
          </div>
        ) : (
          <ScrollTableShell>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>رقم السند</TableHead>
                  <TableHead>التصنيف / شهر الاستقطاع</TableHead>
                  <TableHead className="text-end">المبلغ</TableHead>
                  <TableHead className="text-end">المتبقي</TableHead>
                  <TableHead>التاريخ</TableHead>
                  <TableHead>الحالة والمسار</TableHead>
                  <TableHead className="w-48">إجراء</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const cancellableRequest =
                    r.requestId != null &&
                    ["PENDING_APPROVAL", "APPROVED", "EXPIRED", "LEGACY_UNCLASSIFIED"].includes(r.status);
                  const canPrintReceipt =
                    r.financiallyDisbursed && r.receiptId != null && Number(r.receiptId) > 0;
                  const canDeferLoan =
                    can("payroll.deferInstallment") &&
                    r.financiallyDisbursed &&
                    r.status === "ACTIVE" &&
                    r.sourceType === "INSTALLMENT_LOAN" &&
                    D(r.remaining).gt(0);
                  const isSystemShortage = isSystemShortageAdvance(r);
                  const canWaiveShortage =
                    isOwner &&
                    can("payroll.advanceCancel") &&
                    r.status === "ACTIVE" &&
                    D(r.remaining).gt(0) &&
                    isSystemShortage;
                  const canCancelActive =
                    !isSystemShortage &&
                    can("payroll.advanceCancel") &&
                    r.status === "ACTIVE" &&
                    D(r.remaining).eq(D(r.amount));
                  const canApproveSelfOrOther =
                    isOwner || (me.data?.id != null && Number(r.createdBy) !== Number(me.data.id));
                  const busy =
                    cancelAdvanceM.isPending || cancelRequestM.isPending || reviewRequestM.isPending;

                  return (
                    <TableRow key={r.rowKey}>
                      <TableCell className="font-mono text-xs" dir="ltr">
                        <div className="text-right">{r.voucherNumber ?? "—"}</div>
                      </TableCell>
                      <TableCell className="text-xs">
                        <div>{deductionMonthSummary(r)}</div>
                        {r.note && (
                          <div className="text-2xs text-muted-foreground truncate max-w-52" title={r.note}>
                            {r.note}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-end tabular-nums font-medium" dir="ltr">
                        {iqd(r.amount)}
                      </TableCell>
                      <TableCell className="text-xs text-end tabular-nums font-bold" dir="ltr">
                        <span className={D(r.remaining).gt(0) && r.status === "ACTIVE" ? "text-money-negative" : ""}>
                          {r.financiallyDisbursed ? iqd(r.remaining) : "لم يُصرف"}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground" dir="ltr">
                        <div className="text-right tabular-nums">{fmtDate(r.grantedAt)}</div>
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${
                            STATUS_CLS[r.status] ?? "bg-muted text-muted-foreground"
                          }`}
                        >
                          {STATUS_LABEL[r.status] ?? r.status}
                        </span>
                        <AdvanceWorkflowStepper workflowStatus={r.workflowStatus} />
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canPrintReceipt && (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-7 px-2 text-xs gap-1"
                                title="طباعة السند حرارياً 80مم"
                                onClick={() => void printVoucher(Number(r.receiptId), undefined, "thermal")}
                              >
                                <Receipt aria-hidden className="size-3" /> 80مم
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs gap-1"
                                title="طباعة السند A4"
                                onClick={() => void printVoucher(Number(r.receiptId), undefined, "a4")}
                              >
                                <Printer aria-hidden className="size-3" /> A4
                              </Button>
                            </>
                          )}
                          {cancellableRequest && r.status === "PENDING_APPROVAL" && can("hrEnterprise.loans.review") && canApproveSelfOrOther && (
                            <>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-primary"
                                disabled={busy}
                                onClick={async () => {
                                  const ok = await confirm({
                                    title: `اعتماد طلب سلفة ${r.employeeName}`,
                                    description: `اعتماد سلفة بمبلغ ${iqd(r.amount)} د.ع تمهيداً لصرفها؟`,
                                    confirmText: "اعتماد الطلب",
                                  });
                                  if (ok) reviewRequestM.mutate({ id: r.requestId!, action: "APPROVE" });
                                }}
                              >
                                <Check aria-hidden className="size-3" /> موافقة
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-destructive"
                                disabled={busy}
                                onClick={async () => {
                                  const ok = await confirm({
                                    variant: "danger",
                                    title: `رفض طلب سلفة ${r.employeeName}`,
                                    description: `رفض طلب السلفة بمبلغ ${iqd(r.amount)} د.ع؟`,
                                    confirmText: "رفض الطلب",
                                  });
                                  if (ok) {
                                    reviewRequestM.mutate({
                                      id: r.requestId!,
                                      action: "REJECT",
                                      rejectionReason: "تم الرفض من بطاقة الموظف",
                                    });
                                  }
                                }}
                              >
                                <X aria-hidden className="size-3" /> رفض
                              </Button>
                            </>
                          )}
                          {cancellableRequest && r.status === "APPROVED" && can("hrEnterprise.loans.disburse") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs text-primary gap-1"
                              disabled={busy}
                              onClick={() =>
                                setDisburseTarget({
                                  requestId: r.requestId!,
                                  employeeName: r.employeeName,
                                  amount: String(r.amount),
                                  payrollPeriod: r.payrollPeriod,
                                })
                              }
                            >
                              <Wallet aria-hidden className="size-3" /> صرف
                            </Button>
                          )}
                          {canDeferLoan && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-primary gap-1"
                              onClick={() =>
                                setDeferTarget({
                                  advanceId: Number(r.id),
                                  employeeName: r.employeeName,
                                  amount: String(r.amount),
                                  remaining: String(r.remaining),
                                  monthlyDeduction: r.monthlyDeduction,
                                  deferredForPeriod: r.deferredForPeriod ?? null,
                                })
                              }
                            >
                              <CalendarClock aria-hidden className="size-3" /> تأجيل قسط
                            </Button>
                          )}
                          {cancellableRequest && can("hrEnterprise.loans.cancel") && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-destructive"
                              disabled={busy}
                              onClick={async () => {
                                const ok = await confirm({
                                  variant: "danger",
                                  title: `إلغاء طلب سلفة ${r.employeeName}`,
                                  description: "سيُلغى الطلب غير المصروف دون حركة نقدية أو قيد محاسبي.",
                                  confirmText: "إلغاء الطلب",
                                });
                                if (ok) {
                                  cancelRequestM.mutate({
                                    id: r.requestId!,
                                    reason: "أُلغي من بطاقة الموظف قبل الصرف",
                                  });
                                }
                              }}
                            >
                              <X aria-hidden className="size-3" /> إلغاء
                            </Button>
                          )}
                          {canWaiveShortage && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-destructive gap-1"
                              disabled={busy}
                              onClick={() =>
                                setWaiverTarget({
                                  advanceId: Number(r.id),
                                  employeeName: r.employeeName,
                                  remaining: String(r.remaining),
                                  receiptReferenceNumber: r.receiptReferenceNumber,
                                })
                              }
                            >
                              <ShieldAlert aria-hidden className="size-3" /> إعفاء العجز
                            </Button>
                          )}
                          {canCancelActive && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-destructive"
                              disabled={busy}
                              onClick={async () => {
                                const ok = await confirm({
                                  variant: "danger",
                                  title: `إلغاء سلفة ${r.employeeName}`,
                                  description: r.voucherNumber
                                    ? `تُلغى السلفة (${iqd(r.amount)} د.ع) بعد إلغاء سند صرفها ${r.voucherNumber} أولاً من شاشة السندات.`
                                    : `تُلغى السلفة (${iqd(r.amount)} د.ع) قبل أي خصم.`,
                                  confirmText: "إلغاء السلفة",
                                });
                                if (ok) cancelAdvanceM.mutate({ advanceId: Number(r.id) });
                              }}
                            >
                              <X aria-hidden className="size-3" /> إلغاء
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </ScrollTableShell>
        )}
      </CardContent>

      {disburseTarget && (
        <AdvanceDisburseDialog
          open={!!disburseTarget}
          target={disburseTarget}
          isOwner={isOwner}
          onClose={() => setDisburseTarget(null)}
          onDisbursed={refresh}
        />
      )}

      <DeferLoanInstallmentDialog
        open={!!deferTarget}
        target={deferTarget}
        defaultPeriod={periodFilter || undefined}
        onClose={() => setDeferTarget(null)}
        onDeferred={refresh}
      />

      <ShortageAdvanceWaiverDialog
        target={waiverTarget}
        onClose={() => setWaiverTarget(null)}
        onWaived={refresh}
      />
    </Card>
  );
}
