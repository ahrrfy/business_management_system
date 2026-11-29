import { useMemo, useState } from "react";
import { Link } from "wouter";
import type { ColumnDef } from "@tanstack/react-table";
import { CalendarClock, CheckCircle2, RefreshCw } from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { confirm } from "@/lib/confirm";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  SADAQAH_ALLOCATION_STATUSES,
  buildValidSadaqahMonths,
  formatSadaqahMonthAr,
  monthDisbursementDueDate,
  sadaqahAllocationStatusCompact,
  sadaqahRunStatusCompact,
  type SadaqahAllocationStatus,
} from "@shared/zakatSadaqahTerms";
import type { DisburseTarget } from "./DisburseCharityDialog";

type AllocationRow = RouterOutputs["zakatSadaqah"]["listAllocations"][number];
type MonthlyRunRow = RouterOutputs["zakatSadaqah"]["listMonthlyRuns"][number];

interface SadaqahMonthlyPoolViewProps {
  month: string;
  onMonthChange: (month: string) => void;
  activeScopeBranchId?: number | null;
  canPrepareRun: boolean;
  canApproveRun: boolean;
  canDisburseRun: boolean;
  onRequestDisburse: (target: DisburseTarget) => void;
}

export function SadaqahMonthlyPoolView({
  month,
  onMonthChange,
  activeScopeBranchId = null,
  canPrepareRun,
  canApproveRun,
  canDisburseRun,
  onRequestDisburse,
}: SadaqahMonthlyPoolViewProps) {
  const utils = trpc.useUtils();
  const [statusFilter, setStatusFilter] = useState<string>("");

  const monthOptions = useMemo(() => buildValidSadaqahMonths(month), [month]);
  const dueDateStr = useMemo(() => monthDisbursementDueDate(month), [month]);

  const allocationsQuery = trpc.zakatSadaqah.listAllocations.useQuery(
    {
      month,
      status: statusFilter ? (statusFilter as SadaqahAllocationStatus) : undefined,
      limit: 200,
    },
    {
      placeholderData: (prev) => prev,
      staleTime: 15_000,
    },
  );

  const runsQuery = trpc.zakatSadaqah.listMonthlyRuns.useQuery(undefined, {
    staleTime: 15_000,
  });

  const prepareMutation = trpc.zakatSadaqah.prepareRun.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تم تحديث وتجهيز مسيّر الصدقة الشهري",
        `صافي المبلغ الجاهز للاعتماد والصرف: ${fmtAr(res.netPayable)}`,
      );
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listAllocations.invalidate(),
        utils.zakatSadaqah.listMonthlyRuns.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const approveMutation = trpc.zakatSadaqah.approveRun.useMutation({
    onSuccess: async () => {
      notify.ok(
        ACTION_LABELS.approved,
        "اعتُمد مسيّر الصدقة الشهري وأصبح جاهزاً للصرف.",
      );
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listMonthlyRuns.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const expectedScopeKey =
    activeScopeBranchId != null ? `BRANCH:${activeScopeBranchId}` : "COMPANY";

  const currentRun = useMemo(
    () =>
      (runsQuery.data ?? []).find(
        (r) => r.month === month && r.scopeKey === expectedScopeKey,
      ) ?? null,
    [runsQuery.data, month, expectedScopeKey],
  );

  const allocColumns = useMemo<ColumnDef<AllocationRow>[]>(
    () => [
      {
        accessorKey: "invoiceNumber",
        header: "الفاتورة",
        cell: ({ row }) => (
          <Link
            href={`/invoices/${row.original.invoiceId}`}
            className="font-bold text-primary hover:underline tabular-nums"
          >
            {row.original.invoiceNumber}
          </Link>
        ),
      },
      {
        accessorKey: "netSaleAmount",
        header: "صافي البيع",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">{fmtAr(row.original.netSaleAmount)}</span>
        ),
      },
      {
        accessorKey: "realizedProfit",
        header: "الربح",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">{fmtAr(row.original.realizedProfit)}</span>
        ),
      },
      {
        accessorKey: "allocatedAmount",
        header: "الصدقة",
        meta: { align: "end" },
        cell: ({ row }) => {
          const val = D(row.original.allocatedAmount);
          return (
            <span
              className={`font-bold tabular-nums ${
                val.gt(0) ? "text-primary" : "text-muted-foreground"
              }`}
            >
              {fmtAr(row.original.allocatedAmount)}
            </span>
          );
        },
      },
      {
        id: "retainedProfit",
        accessorFn: (r) =>
          D(r.realizedProfit).minus(D(r.allocatedAmount)).toFixed(2),
        header: "صافي الشركة",
        meta: { align: "end" },
        cell: ({ row }) => {
          const retained = D(row.original.realizedProfit).minus(
            D(row.original.allocatedAmount),
          );
          return (
            <span className="tabular-nums text-money-positive">
              {fmtAr(retained.toFixed(2))}
            </span>
          );
        },
      },
      {
        accessorKey: "status",
        header: "الحالة",
        meta: { align: "center" },
        cell: ({ row }) => (
          <Badge
            variant={
              row.original.status === "ELIGIBLE_ACCRUED" ? "default" : "secondary"
            }
          >
            {sadaqahAllocationStatusCompact(row.original.status)}
          </Badge>
        ),
      },
      {
        accessorKey: "reasonSnapshot",
        header: "التفسير المحاسبي",
        meta: { wrap: true },
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground leading-snug block max-w-[200px] whitespace-normal">
            {row.original.reasonSnapshot ?? "—"}
          </span>
        ),
      },
    ],
    [],
  );

  const runColumns = useMemo<ColumnDef<MonthlyRunRow>[]>(
    () => [
      {
        accessorKey: "month",
        header: "الشهر",
        cell: ({ row }) => (
          <span className="font-bold">
            {formatSadaqahMonthAr(row.original.month)}
          </span>
        ),
      },
      {
        accessorKey: "qualifiedInvoiceCount",
        header: "الفواتير",
        meta: { align: "center" },
        cell: ({ row }) => (
          <span className="tabular-nums">{row.original.qualifiedInvoiceCount}</span>
        ),
      },
      {
        accessorKey: "grossAllocated",
        header: "المستقطع",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">{fmtAr(row.original.grossAllocated)}</span>
        ),
      },
      {
        accessorKey: "carryoverDeducted",
        header: "المقاصة",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">
            {fmtAr(row.original.carryoverDeducted)}
          </span>
        ),
      },
      {
        accessorKey: "netPayable",
        header: "الصافي للصرف",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="font-bold tabular-nums">
            {fmtAr(row.original.netPayable)}
          </span>
        ),
      },
      {
        accessorKey: "paidAmount",
        header: "المصروف",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums text-money-positive">
            {fmtAr(row.original.paidAmount)}
          </span>
        ),
      },
      {
        accessorKey: "status",
        header: "الحالة",
        meta: { align: "center" },
        cell: ({ row }) => (
          <Badge
            variant={
              row.original.status === "DISBURSED" ? "default" : "secondary"
            }
          >
            {sadaqahRunStatusCompact(row.original.status)}
          </Badge>
        ),
      },
      {
        id: "actions",
        header: "الإجراء",
        meta: { align: "center" },
        cell: ({ row }) => {
          const r = row.original;
          const rem = D(r.remainingUnpaid);
          const showApprove =
            canApproveRun &&
            (r.status === "DRAFT" || r.status === "PENDING_APPROVAL");
          const showDisburse =
            canDisburseRun && rem.gt(0) && r.status !== "DISBURSED";
          if (!showApprove && !showDisburse) return null;
          return (
            <div className="flex items-center justify-center gap-1.5">
              {showApprove && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={approveMutation.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      variant: "info",
                      title: `اعتماد مسيّر صدقة ${formatSadaqahMonthAr(r.month)}؟`,
                      description: `صافي المبلغ المعتمد للصرف بعد مقاصة المرتجعات: ${fmtAr(r.netPayable)}.`,
                      confirmText: ACTION_LABELS.approve,
                    });
                    if (ok) approveMutation.mutate({ runId: r.id });
                  }}
                >
                  <CheckCircle2 className="size-3.5 me-1" />
                  {ACTION_LABELS.approve}
                </Button>
              )}
              {showDisburse && (
                <Button
                  size="sm"
                  onClick={() =>
                    onRequestDisburse({
                      kind: "SADAQAH_RUN",
                      month: r.month,
                      runId: r.id,
                      suggestedAmount: r.remainingUnpaid,
                      title: `صرف مسيّر صدقة ${formatSadaqahMonthAr(r.month)}`,
                    })
                  }
                >
                  صرف الآن
                </Button>
              )}
            </div>
          );
        },
      },
    ],
    [approveMutation, canApproveRun, canDisburseRun, onRequestDisburse],
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 lg:max-w-xl flex-1">
            <AppSelect
              value={month}
              onValueChange={onMonthChange}
              aria-label="شهر الاستحقاق"
            >
              {monthOptions.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </AppSelect>

            <AppSelect
              value={statusFilter}
              onValueChange={setStatusFilter}
              aria-label="تصفية حسب حالة الاستقطاع"
            >
              <option value="">كل حالات الفواتير</option>
              {SADAQAH_ALLOCATION_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {sadaqahAllocationStatusCompact(st)}
                </option>
              ))}
            </AppSelect>
          </div>

          <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground px-2 py-1 rounded-md bg-muted/40">
              <CalendarClock className="size-3.5 text-primary shrink-0" />
              <span>موعد الصرف نهاية الشهر: {dueDateStr}</span>
            </span>

            {(canPrepareRun ||
              (canDisburseRun &&
                currentRun &&
                D(currentRun.remainingUnpaid).gt(0))) && (
              <div className="flex flex-wrap items-center gap-2">
                {canPrepareRun && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={prepareMutation.isPending}
                    onClick={() => prepareMutation.mutate({ month })}
                  >
                    <RefreshCw className="size-3.5 me-1.5" />
                    تحديث وتجهيز المسيّر
                  </Button>
                )}
                {canDisburseRun &&
                  currentRun &&
                  D(currentRun.remainingUnpaid).gt(0) && (
                    <Button
                      size="sm"
                      onClick={() =>
                        onRequestDisburse({
                          kind: "SADAQAH_RUN",
                          month,
                          runId: currentRun.id,
                          suggestedAmount: currentRun.remainingUnpaid,
                          title: `صرف مسيّر صدقة ${formatSadaqahMonthAr(month)}`,
                        })
                      }
                    >
                      صرف المتبقي ({fmtAr(currentRun.remainingUnpaid)})
                    </Button>
                  )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-2">
          <h2 className="text-sm font-bold">
            تفصيل فواتير {formatSadaqahMonthAr(month)} وصمام حماية الربح
          </h2>
          <DataTable
            columns={allocColumns}
            data={allocationsQuery.data ?? []}
            loading={allocationsQuery.isLoading}
            externalFiltersActive={Boolean(statusFilter)}
            searchPlaceholder="بحث برقم الفاتورة أو التفسير..."
            emptyText="لا توجد فواتير مسجلة في صندوق الصدقة لهذا الشهر بعد."
            mobileCardRenderer={(row) => {
              const retained = D(row.realizedProfit).minus(D(row.allocatedAmount));
              return (
                <div className="rounded-lg border bg-card p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <Link
                      href={`/invoices/${row.invoiceId}`}
                      className="font-bold text-sm text-primary hover:underline tabular-nums"
                    >
                      {row.invoiceNumber}
                    </Link>
                    <Badge
                      variant={
                        row.status === "ELIGIBLE_ACCRUED" ? "default" : "secondary"
                      }
                    >
                      {sadaqahAllocationStatusCompact(row.status)}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t">
                    <div>
                      <span className="text-muted-foreground">صافي البيع: </span>
                      <strong className="tabular-nums">
                        {fmtAr(row.netSaleAmount)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">الربح: </span>
                      <strong className="tabular-nums">
                        {fmtAr(row.realizedProfit)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">الصدقة: </span>
                      <strong className="tabular-nums text-primary">
                        {fmtAr(row.allocatedAmount)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">المتبقي للشركة: </span>
                      <strong className="tabular-nums text-money-positive">
                        {fmtAr(retained.toFixed(2))}
                      </strong>
                    </div>
                  </div>
                  {row.reasonSnapshot && (
                    <p className="text-muted-foreground pt-1 border-t">
                      {row.reasonSnapshot}
                    </p>
                  )}
                </div>
              );
            }}
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-2">
          <h2 className="text-sm font-bold">سجل المسيّرات الشهرية المعتمدة</h2>
          <DataTable
            columns={runColumns}
            data={runsQuery.data ?? []}
            loading={runsQuery.isLoading}
            searchable={false}
            bounded={false}
            emptyText="لم يُجهز أي مسيّر شهري بعد؛ اضغط «تحديث وتجهيز المسيّر» لتجميع استقطاعات الشهر."
            mobileCardRenderer={(r) => {
              const rem = D(r.remainingUnpaid);
              const showApprove =
                canApproveRun &&
                (r.status === "DRAFT" || r.status === "PENDING_APPROVAL");
              const showDisburse =
                canDisburseRun && rem.gt(0) && r.status !== "DISBURSED";
              return (
                <div className="rounded-lg border bg-card p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm">
                      {formatSadaqahMonthAr(r.month)}
                    </span>
                    <Badge
                      variant={r.status === "DISBURSED" ? "default" : "secondary"}
                    >
                      {sadaqahRunStatusCompact(r.status)}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t">
                    <div>
                      <span className="text-muted-foreground">الصافي للصرف: </span>
                      <strong className="tabular-nums">{fmtAr(r.netPayable)}</strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">المصروف: </span>
                      <strong className="tabular-nums text-money-positive">
                        {fmtAr(r.paidAmount)}
                      </strong>
                    </div>
                  </div>
                  {(showApprove || showDisburse) && (
                    <div className="flex flex-wrap justify-end gap-2 pt-2 border-t">
                      {showApprove && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={approveMutation.isPending}
                          onClick={async () => {
                            const ok = await confirm({
                              variant: "info",
                              title: `اعتماد مسيّر صدقة ${formatSadaqahMonthAr(r.month)}؟`,
                              description: `صافي المبلغ المعتمد للصرف بعد مقاصة المرتجعات: ${fmtAr(r.netPayable)}.`,
                              confirmText: ACTION_LABELS.approve,
                            });
                            if (ok) approveMutation.mutate({ runId: r.id });
                          }}
                        >
                          <CheckCircle2 className="size-3.5 me-1" />
                          {ACTION_LABELS.approve}
                        </Button>
                      )}
                      {showDisburse && (
                        <Button
                          size="sm"
                          onClick={() =>
                            onRequestDisburse({
                              kind: "SADAQAH_RUN",
                              month: r.month,
                              runId: r.id,
                              suggestedAmount: r.remainingUnpaid,
                              title: `صرف مسيّر صدقة ${formatSadaqahMonthAr(r.month)}`,
                            })
                          }
                        >
                          صرف الآن
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            }}
          />
        </CardContent>
      </Card>
    </div>
  );
}
