import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { CalendarClock, CheckCircle2, RefreshCw } from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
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
import {
  SadaqahAllocationsTable,
  type EnrichedAllocationRow,
} from "./SadaqahAllocationsTable";

type MonthlyRunRow = RouterOutputs["zakatSadaqah"]["listMonthlyRuns"][number];

interface SadaqahMonthlyPoolViewProps {
  month: string;
  onMonthChange: (month: string) => void;
  activeScopeBranchId?: number | null;
  canPrepareRun: boolean;
  canApproveRun: boolean;
  canDisburseRun: boolean;
  isOwner?: boolean;
  onRequestDisburse: (target: DisburseTarget) => void;
}

export function SadaqahMonthlyPoolView({
  month,
  onMonthChange,
  activeScopeBranchId = null,
  canPrepareRun,
  canApproveRun,
  canDisburseRun,
  isOwner = false,
  onRequestDisburse,
}: SadaqahMonthlyPoolViewProps) {
  const utils = trpc.useUtils();
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");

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

  const voidRunMutation = trpc.zakatSadaqah.voidSadaqahRun.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء مسيّر الصدقة غير المصروف وتحرير بنوده.");
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listAllocations.invalidate(),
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
          const showVoid =
            isOwner && D(r.paidAmount ?? 0).lte(0) && r.status !== "DISBURSED";
          if (!showApprove && !showDisburse && !showVoid) return null;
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
              {showVoid && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  disabled={voidRunMutation.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      variant: "danger",
                      title: `إلغاء مسيّر صدقة ${formatSadaqahMonthAr(r.month)}؟`,
                      description: "سيتم حذف المسيّر غير المصروف وتحرير فواتيره والترحيلات المرتبطة به.",
                      confirmText: "إلغاء المسيّر",
                    });
                    if (ok) {
                      voidRunMutation.mutate({
                        runId: r.id,
                        reason: `إلغاء مسيّر صدقة ${r.month} قبل الصرف`,
                      });
                    }
                  }}
                >
                  إلغاء
                </Button>
              )}
            </div>
          );
        },
      },
    ],
    [approveMutation, voidRunMutation, canApproveRun, canDisburseRun, onRequestDisburse],
  );

  const filteredAllocations = useMemo(() => {
    const all = (allocationsQuery.data ?? []) as EnrichedAllocationRow[];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (row) =>
        row.invoiceNumber.toLowerCase().includes(q) ||
        (row.workOrderNumber ?? "").toLowerCase().includes(q) ||
        (row.reasonSnapshot ?? "").toLowerCase().includes(q),
    );
  }, [allocationsQuery.data, searchQuery]);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 rounded-xl border border-border/75 bg-muted/35 px-2.5 py-1.5">
        <AppSelect
          value={month}
          onValueChange={onMonthChange}
          aria-label="شهر الاستحقاق"
          className="h-8 w-40 text-xs shrink-0"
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
          className="h-8 w-44 text-xs shrink-0"
        >
          <option value="">كل حالات الفواتير</option>
          {SADAQAH_ALLOCATION_STATUSES.map((st) => (
            <option key={st} value={st}>
              {sadaqahAllocationStatusCompact(st)}
            </option>
          ))}
        </AppSelect>

        <div className="min-w-48 flex-1">
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="بحث برقم الفاتورة أو أمر الشغل أو التفسير..."
            className="h-8 text-xs"
          />
        </div>

        <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground px-2 py-1 rounded-md bg-background/80 border border-border/60 shrink-0">
          <CalendarClock className="size-3 text-primary shrink-0" aria-hidden />
          <span>استحقاق: {dueDateStr}</span>
        </span>

        {canPrepareRun && (
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs shrink-0"
            disabled={prepareMutation.isPending}
            onClick={() => prepareMutation.mutate({ month })}
          >
            <RefreshCw className="size-3.5 me-1" aria-hidden />
            تحديث وتجهيز المسيّر
          </Button>
        )}
      </div>

      <Card className="overflow-hidden py-0 gap-0">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
          <h2 className="text-xs font-bold">
            تفصيل فواتير {formatSadaqahMonthAr(month)} وصمام حماية الربح
          </h2>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {filteredAllocations.length} فاتورة
          </span>
        </div>
        <CardContent className="p-0">
          <SadaqahAllocationsTable
            rows={filteredAllocations}
            loading={allocationsQuery.isLoading}
            externalFiltersActive={Boolean(statusFilter || searchQuery.trim())}
          />
        </CardContent>
      </Card>

      <Card className="overflow-hidden py-0 gap-0">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
          <h2 className="text-xs font-bold">سجل المسيّرات الشهرية المعتمدة</h2>
        </div>
        <CardContent className="p-0">
          <DataTable
            embedded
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
