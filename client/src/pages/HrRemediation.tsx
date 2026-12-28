import { useMemo, useState } from "react";
import { Link, useSearch } from "wouter";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertTriangle, CheckCircle2, FlaskConical, RefreshCcw, ShieldAlert, Trash2 } from "lucide-react";
import { recentBaghdadMonths } from "@shared/hr";
import { DataTable } from "@/components/data-table/DataTable";
import { canUserCrossBranches, resolveScopedBranchFilter, ScopedBranchSelect } from "@/components/form/ScopedBranchSelect";
import { AdvanceDisburseDialog, type AdvanceDisburseTarget } from "@/components/hr/AdvanceDisburseDialog";
import { ExpiredAdvanceRemediationDialog, type ExpiredAdvanceTarget } from "@/components/hr/ExpiredAdvanceRemediationDialog";
import { PayrollItemRemediationDialog, type PayrollItemRemediationTarget } from "@/components/hr/PayrollItemRemediationDialog";
import { RetroactiveTerminationDialog, type RetroactiveTerminationTarget } from "@/components/hr/RetroactiveTerminationDialog";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { confirm } from "@/lib/confirm";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type DryRunAudit = RouterOutputs["hrRemediation"]["dryRunAudit"];
type UndisbursedAdvanceRow = DryRunAudit["undisbursedAdvances"][number];
type PostTermRow = DryRunAudit["postTerminationPayrollItems"][number];
type PendingTermRow = DryRunAudit["pendingTerminations"][number];

export default function HrRemediation() {
  const search = useSearch();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const initialPeriod = useMemo(() => {
    const p = params.get("period");
    return p && /^\d{4}-\d{2}$/.test(p) ? p : recentBaghdadMonths(1)[0];
  }, [params]);
  const initialEmployee = useMemo(() => {
    const raw = Number(params.get("employee") ?? 0);
    return Number.isInteger(raw) && raw > 0 ? raw : undefined;
  }, [params]);

  const [period, setPeriod] = useState(initialPeriod);
  const [branchFilter, setBranchFilter] = useState("");
  const [employeeFilter, setEmployeeFilter] = useState<number | undefined>(initialEmployee);
  const [expiredTarget, setExpiredTarget] = useState<ExpiredAdvanceTarget | null>(null);
  const [disburseTarget, setDisburseTarget] = useState<AdvanceDisburseTarget | null>(null);
  const [itemTarget, setItemTarget] = useState<PayrollItemRemediationTarget | null>(null);
  const [retroTarget, setRetroTarget] = useState<RetroactiveTerminationTarget | null>(null);

  const utils = typeof trpc.useUtils === "function" ? trpc.useUtils() : null;
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;
  const canCross = canUserCrossBranches(me.data);
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: isOwner });
  const scopedBranchId = resolveScopedBranchFilter(me.data, branchFilter);

  const periodOptions = useMemo(() => {
    const list = recentBaghdadMonths(18);
    return list.includes(period) ? list : [period, ...list];
  }, [period]);

  const auditQ = trpc.hrRemediation.dryRunAudit.useQuery(
    { period, branchId: scopedBranchId, employeeId: employeeFilter },
    { enabled: isOwner },
  );
  const resolveExpiredMut = trpc.hrRemediation.resolveExpiredAdvance.useMutation();
  const refreshAudit = async () => {
    await auditQ.refetch();
    await Promise.all([
      utils?.payroll?.preflightReadiness?.invalidate?.(),
      utils?.promotions?.listTerminations?.invalidate?.(),
    ]);
  };
  const reviewLoanMut = trpc.hrEnterprise.loans.review.useMutation({
    onSuccess: async () => {
      notify.ok("تم اعتماد طلب السلفة");
      await refreshAudit();
    },
    onError: (err) => notify.err(err),
  });
  const cancelLoanMut = trpc.hrEnterprise.loans.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب السلفة قبل الصرف");
      await refreshAudit();
    },
    onError: (err) => notify.err(err),
  });
  const cancelOrphanMut =
    trpc.hrRemediation.cancelOrphanPendingTerminations.useMutation({
      onSuccess: async (res) => {
        notify.ok(
          res.cancelledCount > 1
            ? `تم تنظيف ${res.cancelledCount} طلبات إنهاء خدمة معلّقة يتيمة دون تعديل حالة الموظفين`
            : "تم إلغاء طلب إنهاء الخدمة المعلّق اليتيم دون تعديل حالة الموظف",
        );
        await refreshAudit();
      },
      onError: (err) => notify.err(err),
    });
  const cancelPendingTermMut = trpc.promotions.cancelTermination.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب إنهاء الخدمة المعلّق");
      await refreshAudit();
    },
    onError: (err) => notify.err(err),
  });
  const loanActionBusy = reviewLoanMut.isPending || cancelLoanMut.isPending;
  const termActionBusy =
    cancelOrphanMut.isPending || cancelPendingTermMut.isPending;

  const advColumns = useMemo<ColumnDef<UndisbursedAdvanceRow>[]>(() => [
    {
      accessorKey: "employeeName",
      header: "الموظف",
      cell: ({ row }) => (
        <div className="font-medium">
          {row.original.employeeName}{" "}
          <span className="text-xs text-muted-foreground" dir="ltr">#{row.original.employeeId}</span>
        </div>
      ),
    },
    {
      accessorKey: "payrollPeriod",
      header: "شهر السلفة",
      cell: ({ row }) => <span dir="ltr" className="tabular-nums">{row.original.payrollPeriod}</span>,
    },
    {
      accessorKey: "amount",
      header: "المبلغ",
      meta: { kind: "money" },
      cell: ({ row }) => <div className="text-end tabular-nums" dir="ltr">{iqd(row.original.amount)} د.ع</div>,
    },
    {
      id: "status",
      header: "الحالة",
      cell: ({ row }) => (
        <span className="inline-flex rounded-full px-2 py-0.5 text-2xs badge-status-pending">
          {row.original.isExpired ? "منتهية الشهر (لم تُصرف)" : row.original.status === "APPROVED" ? "معتمدة بانتظار الصرف" : "بانتظار الاعتماد"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "إجراء",
      cell: ({ row }) =>
        row.original.isExpired ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setExpiredTarget({
                requestId: row.original.requestId,
                employeeName: row.original.employeeName,
                amount: row.original.amount,
                payrollPeriod: row.original.payrollPeriod,
                status: row.original.status,
              })
            }
          >
            معالجة السلفة
          </Button>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {row.original.status === "PENDING" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loanActionBusy}
                onClick={async () => {
                  const ok = await confirm({
                    title: `اعتماد طلب سلفة ${row.original.employeeName}`,
                    description: `اعتماد طلب السلفة للشهر الحالي (${iqd(row.original.amount)} د.ع) تمهيداً لصرفها؟`,
                    confirmText: "اعتماد الطلب",
                  });
                  if (ok) {
                    reviewLoanMut.mutate({ id: row.original.requestId, action: "APPROVE" });
                  }
                }}
              >
                موافقة
              </Button>
            )}
            {row.original.status === "APPROVED" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loanActionBusy}
                onClick={() =>
                  setDisburseTarget({
                    requestId: row.original.requestId,
                    employeeName: row.original.employeeName,
                    amount: row.original.amount,
                    payrollPeriod: row.original.payrollPeriod,
                  })
                }
              >
                صرف السلفة
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={loanActionBusy}
              onClick={async () => {
                const ok = await confirm({
                  variant: "danger",
                  title: `إلغاء طلب سلفة ${row.original.employeeName}`,
                  description: "سيُلغى الطلب غير المصروف للشهر الحالي دون أثر مالي.",
                  confirmText: "إلغاء الطلب",
                });
                if (ok) {
                  cancelLoanMut.mutate({
                    id: row.original.requestId,
                    reason: "أُلغي من شاشة المعالجة التصحيحية قبل الصرف",
                  });
                }
              }}
            >
              إلغاء الطلب
            </Button>
          </div>
        ),
    },
  ], [loanActionBusy]);

  const postTermColumns = useMemo<ColumnDef<PostTermRow>[]>(() => [
    {
      accessorKey: "employeeName",
      header: "الموظف",
      cell: ({ row }) => (
        <div>
          <div className="font-medium">
            {row.original.employeeName} <span className="text-xs text-muted-foreground" dir="ltr">#{row.original.employeeId}</span>
          </div>
          <div className="text-2xs text-muted-foreground">آخر يوم عمل: {row.original.effectiveTerminationDay ?? "غير محدد"}</div>
        </div>
      ),
    },
    {
      accessorKey: "period",
      header: "الفترة / المسيّر",
      cell: ({ row }) => <span dir="ltr" className="tabular-nums">{row.original.period} · #{row.original.runId}</span>,
    },
    {
      accessorKey: "net",
      header: "الصافي",
      meta: { kind: "money" },
      cell: ({ row }) => <div className="text-end tabular-nums" dir="ltr">{iqd(row.original.net)} د.ع</div>,
    },
    {
      id: "state",
      header: "وضع المعالجة",
      cell: ({ row }) => (
        <span className={`inline-flex rounded-full px-2 py-0.5 text-2xs ${row.original.alreadyReversed ? "badge-status-active" : "badge-status-pending"}`}>
          {row.original.alreadyReversed ? "معكوس محاسبياً" : row.original.activePaymentEventId ? "مدفوع بعد الإنهاء" : "معتمد بعد الإنهاء"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "إجراء",
      cell: ({ row }) => (
        <div className="flex flex-wrap gap-1.5">
          {!row.original.alreadyReversed && (
            <Button type="button" size="sm" variant="outline" onClick={() => setItemTarget({
              runId: row.original.runId, itemId: row.original.itemId, employeeId: row.original.employeeId,
              employeeName: row.original.employeeName, period: row.original.period, branchId: row.original.branchId,
              gross: row.original.gross, net: row.original.net, activePaymentEventId: row.original.activePaymentEventId,
              paymentMethod: row.original.paymentMethod, cashBucket: row.original.cashBucket,
            })}>
              عكس البند
            </Button>
          )}
          {row.original.employmentStatus !== "terminated" && (
            <Button type="button" size="sm" variant="destructive" onClick={() => setRetroTarget({
              employeeId: row.original.employeeId, employeeName: row.original.employeeName, branchId: row.original.branchId,
              existingTerminationId: row.original.terminationStatus === "pending" ? row.original.terminationId : null,
              existingLastDay: row.original.effectiveTerminationDay,
            })}>
              إنهاء بأثر رجعي
            </Button>
          )}
        </div>
      ),
    },
  ], []);

  const termColumns = useMemo<ColumnDef<PendingTermRow>[]>(() => [
    {
      accessorKey: "employeeName",
      header: "الموظف",
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="font-medium">
            {row.original.employeeName}{" "}
            <span className="text-xs text-muted-foreground" dir="ltr">#{row.original.employeeId}</span>
          </div>
          {row.original.hasCompletedTermination && (
            <span className="inline-flex rounded-full px-2 py-0.5 text-2xs badge-status-cancelled">
              طلب معلّق يتيم / مكرر
            </span>
          )}
        </div>
      ),
    },
    {
      accessorKey: "lastDay",
      header: "آخر يوم عمل",
      cell: ({ row }) => <span dir="ltr" className="tabular-nums">{row.original.lastDay}</span>,
    },
    {
      accessorKey: "settlement",
      header: "التسوية",
      meta: { kind: "money" },
      cell: ({ row }) => <div className="text-end tabular-nums" dir="ltr">{iqd(row.original.settlement)} د.ع</div>,
    },
    {
      id: "conflicts",
      header: "تداخل الرواتب",
      cell: ({ row }) => (
        <span className="text-xs">
          {row.original.conflictingRuns.length > 0 ? `${row.original.conflictingRuns.length} مسيّر متداخل` : "لا يوجد تداخل"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "إجراء",
      cell: ({ row }) => {
        const t = row.original;
        if (t.hasCompletedTermination) {
          const firstConflict = t.conflictingRuns[0] ?? null;
          return (
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={termActionBusy}
                onClick={async () => {
                  const ok = await confirm({
                    variant: "warning",
                    title: `إلغاء الطلب اليتيم لـ ${t.employeeName}`,
                    description:
                      "للموظف إنهاء خدمة مكتمل مسبقاً؛ سيُحذف هذا الطلب المعلّق المكرّر فقط دون أي تغيير في حالة الموظف.",
                    confirmText: "إلغاء الطلب اليتيم",
                  });
                  if (ok) {
                    cancelOrphanMut.mutate({
                      terminationIds: [t.terminationId],
                      reason: "إلغاء طلب إنهاء خدمة معلّق يتيم من المعالجة التصحيحية",
                    });
                  }
                }}
              >
                إلغاء الطلب اليتيم
              </Button>
              {firstConflict && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() =>
                    setItemTarget({
                      runId: firstConflict.runId,
                      itemId: firstConflict.itemId,
                      employeeId: t.employeeId,
                      employeeName: t.employeeName,
                      period: firstConflict.period,
                      branchId: t.branchId,
                      gross: firstConflict.gross ?? firstConflict.net,
                      net: firstConflict.net,
                      activePaymentEventId: firstConflict.activePaymentEventId ?? null,
                      paymentMethod: firstConflict.paymentMethod ?? null,
                      cashBucket: firstConflict.cashBucket ?? null,
                    })
                  }
                >
                  عكس البند المتداخل
                </Button>
              )}
            </div>
          );
        }
        return (
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() =>
                setRetroTarget({
                  employeeId: t.employeeId,
                  employeeName: t.employeeName,
                  branchId: t.branchId,
                  existingTerminationId: t.terminationId,
                  existingLastDay: t.lastDay,
                  existingType: t.terminationType,
                  existingSettlement: t.settlement,
                  conflictingRuns: t.conflictingRuns,
                })
              }
            >
              إكمال وعكس المتداخل
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={termActionBusy}
              onClick={async () => {
                const ok = await confirm({
                  variant: "warning",
                  title: `إلغاء طلب إنهاء الخدمة المعلّق لـ ${t.employeeName}`,
                  description:
                    "سيُلغى الطلب المعلّق دون تعديل الحالة الوظيفية الحالية للموظف.",
                  confirmText: "إلغاء الطلب المعلّق",
                });
                if (ok) {
                  cancelPendingTermMut.mutate({
                    id: t.terminationId,
                    reason: "إلغاء طلب إنهاء خدمة معلّق من شاشة المعالجة التصحيحية",
                  });
                }
              }}
            >
              إلغاء الطلب المعلّق
            </Button>
          </div>
        );
      },
    },
  ], [termActionBusy]);

  if (!me.isLoading && !isOwner) {
    return (
      <div className="space-y-4">
        <PageHeader title="المعالجة التصحيحية للموارد البشرية" description="شاشة محصورة بمالك النظام لتشخيص ومعالجة حوادث السلف والرواتب وإنهاء الخدمة." />
        <Card><CardContent className="p-6 flex items-center gap-3 text-sm text-muted-foreground">
          <ShieldAlert className="size-5 text-destructive shrink-0" />
          <span>الوصول إلى أدوات التدقيق (معاينة تجريبية بلا حفظ) والمعالجة التصحيحية محصور بحساب مالك النظام النشط.</span>
        </CardContent></Card>
      </div>
    );
  }

  const data = auditQ.data;
  const orphanPendingTerminations = (data?.pendingTerminations ?? []).filter(
    (t) => t.hasCompletedTermination,
  );
  return (
    <div className="space-y-4">
      <PageHeader
        title="المعالجة التصحيحية للموارد البشرية"
        description="تشخيص الحالات العالقة (معاينة تجريبية بلا حفظ) للسلف المنتهية والرواتب المصروفة وإنهاء الخدمة بأثر رجعي."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <AppSelect aria-label="فترة التدقيق" value={period} onValueChange={setPeriod} className="w-36">
              {periodOptions.map((p) => <option key={p} value={p}>{p}</option>)}
            </AppSelect>
            {canCross && <ScopedBranchSelect user={me.data} branches={branchesQ.data} value={branchFilter} onValueChange={setBranchFilter} className="w-44" />}
            {employeeFilter != null && (
              <Button type="button" size="sm" variant="outline" onClick={() => setEmployeeFilter(undefined)}>
                إلغاء تصفية الموظف #{employeeFilter}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => void refreshAudit()} disabled={auditQ.isFetching}>
              <RefreshCcw className="size-4" /> تحديث الفحص
            </Button>
          </div>
        }
      />

      <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]">
        <CardContent className="p-3 flex items-start gap-2.5 text-xs">
          <FlaskConical className="size-4 shrink-0 text-[var(--sem-warn)] mt-0.5" aria-hidden />
          <div className="space-y-1">
            <div className="font-semibold text-[var(--sem-warn)]">
              وضع التدقيق الآمن (معاينة تجريبية بلا حفظ) — لا يُعدَّل أي سجل تلقائياً
            </div>
            <p className="text-muted-foreground">
              {data
                ? `${data.glImpactPreview.undisbursedAdvancesDisburseNote} | عكس ما بعد الإنهاء نقداً: ${iqd(data.glImpactPreview.postTerminationCashReturnPreview.totalCashIn)} د.ع | تحويل إلى ذمة: ${iqd(data.glImpactPreview.postTerminationReceivablePreview.totalAdvancesDebit)} د.ع`
                : "جارٍ فحص بيانات الفترة المحددة..."}
            </p>
          </div>
        </CardContent>
      </Card>

      {auditQ.isError && <ErrorState message="تعذّر تحميل تقرير التدقيق التصحيحي." onRetry={() => void auditQ.refetch()} />}

      {data && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Card><CardContent className="p-3 space-y-1">
              <div className="text-xs text-muted-foreground">سلف غير مصروفة / منتهية</div>
              <div className="text-lg font-bold tabular-nums" dir="ltr">{data.summary.undisbursedLoanCount} ({iqd(data.summary.undisbursedLoanAmount)} د.ع)</div>
            </CardContent></Card>
            <Card><CardContent className="p-3 space-y-1">
              <div className="text-xs text-muted-foreground">إنهاءات خدمة معلقة</div>
              <div className="text-lg font-bold tabular-nums" dir="ltr">{data.summary.pendingTerminationCount}</div>
            </CardContent></Card>
            <Card><CardContent className="p-3 space-y-1">
              <div className="text-xs text-muted-foreground">رواتب مصروفة بعد الإنهاء</div>
              <div className="text-lg font-bold tabular-nums" dir="ltr">{data.summary.postTerminationPayrollCount} ({iqd(data.summary.postTerminationPayrollAmount)} د.ع)</div>
            </CardContent></Card>
          </div>

          {data.summary.totalIssues === 0 && (
            <Card><CardContent className="p-4 flex items-center gap-2 text-sm text-money-positive">
              <CheckCircle2 className="size-4 shrink-0" />
              <span>لا توجد حالات عالقة في الفترة {data.period}.</span>
            </CardContent></Card>
          )}

          {data.pendingAdvanceReceipts.length > 0 && (
            <Card className="border-[var(--sem-warn)]/40"><CardContent className="p-3 text-xs flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="size-4 text-[var(--sem-warn)] shrink-0" />
                <span>توجد {data.pendingAdvanceReceipts.length} سندات صرف سلف بانتظار الاعتماد بمجموع <strong dir="ltr" className="tabular-nums">{iqd(data.summary.pendingAdvanceReceiptAmount)} د.ع</strong>.</span>
              </div>
              <Link href="/treasury?tab=vouchers" className="font-medium text-primary underline underline-offset-2 whitespace-nowrap">
                فتح سندات الخزينة للاعتماد
              </Link>
            </CardContent></Card>
          )}

          <Card><CardHeader className="pb-2"><CardTitle className="text-base">1. السلف غير المصروفة والمنتهية ({data.undisbursedAdvances.length})</CardTitle></CardHeader><CardContent className="p-0">
            <DataTable columns={advColumns} data={data.undisbursedAdvances} searchable={false} />
          </CardContent></Card>

          <Card><CardHeader className="pb-2"><CardTitle className="text-base">2. بنود رواتب بعد الإنهاء ({data.postTerminationPayrollItems.length})</CardTitle></CardHeader><CardContent className="p-0">
            <DataTable columns={postTermColumns} data={data.postTerminationPayrollItems} searchable={false} />
          </CardContent></Card>

          <Card>
            <CardHeader className="pb-2 flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">3. طلبات إنهاء الخدمة المعلقة / بأثر رجعي ({data.pendingTerminations.length})</CardTitle>
              {orphanPendingTerminations.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={termActionBusy}
                  onClick={async () => {
                    const ok = await confirm({
                      variant: "warning",
                      title: "تنظيف كل الطلبات المعلّقة اليتيمة",
                      description: `سيُحذف ${orphanPendingTerminations.length} طلب إنهاء خدمة معلّق مكرّر لموظفين لديهم إنهاء خدمة مكتمل مسبقاً، دون المساس بحالة أي موظف.`,
                      confirmText: "تنظيف الطلبات اليتيمة",
                    });
                    if (ok) {
                      cancelOrphanMut.mutate({
                        branchId: scopedBranchId,
                        employeeId: employeeFilter,
                        reason: "تنظيف جماعي لطلبات إنهاء الخدمة المعلّقة اليتيمة",
                      });
                    }
                  }}
                >
                  <Trash2 className="size-3.5" /> تنظيف كل الطلبات المعلّقة اليتيمة ({orphanPendingTerminations.length})
                </Button>
              )}
            </CardHeader>
            <CardContent className="p-0">
              <DataTable columns={termColumns} data={data.pendingTerminations} searchable={false} />
            </CardContent>
          </Card>
        </>
      )}

      <ExpiredAdvanceRemediationDialog open={Boolean(expiredTarget)} target={expiredTarget} isOwner={isOwner} submitOverride={resolveExpiredMut} onClose={() => setExpiredTarget(null)} onResolved={refreshAudit} />
      <AdvanceDisburseDialog open={Boolean(disburseTarget)} target={disburseTarget} isOwner={isOwner} onClose={() => setDisburseTarget(null)} onDisbursed={refreshAudit} />
      <PayrollItemRemediationDialog open={Boolean(itemTarget)} target={itemTarget} onClose={() => setItemTarget(null)} onSuccess={refreshAudit} />
      <RetroactiveTerminationDialog open={Boolean(retroTarget)} target={retroTarget} onClose={() => setRetroTarget(null)} onSuccess={refreshAudit} />
    </div>
  );
}
