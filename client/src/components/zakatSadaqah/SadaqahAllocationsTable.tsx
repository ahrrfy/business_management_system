import { useMemo } from "react";
import { Link } from "wouter";
import type { ColumnDef } from "@tanstack/react-table";
import { ClipboardList, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/data-table/DataTable";
import { D, fmtAr } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import { sadaqahAllocationStatusCompact } from "@shared/zakatSadaqahTerms";
import type { HistoricalWorkOrderCostStatus } from "@shared/workOrderInvoiceContract";

type BaseAllocationRow = RouterOutputs["zakatSadaqah"]["listAllocations"][number];

export type EnrichedAllocationRow = BaseAllocationRow & {
  invoiceCostTotal?: string | null;
  materialsCost?: string | null;
  workOrderId?: number | null;
  workOrderNumber?: string | null;
  historicalCostStatus?: HistoricalWorkOrderCostStatus | null;
};

function deriveTotalCost(row: EnrichedAllocationRow): string {
  if (row.invoiceCostTotal != null && row.invoiceCostTotal !== "") {
    return String(row.invoiceCostTotal);
  }
  const derived = D(row.netSaleAmount).minus(D(row.realizedProfit));
  return derived.gt(0) ? derived.toFixed(2) : "0.00";
}

export interface SadaqahAllocationsTableProps {
  rows: EnrichedAllocationRow[];
  loading: boolean;
  externalFiltersActive: boolean;
}

export function SadaqahAllocationsTable({
  rows,
  loading,
  externalFiltersActive,
}: SadaqahAllocationsTableProps) {
  const columns = useMemo<ColumnDef<EnrichedAllocationRow>[]>(
    () => [
      {
        accessorKey: "invoiceNumber",
        header: "الفاتورة",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex flex-col items-start gap-0.5">
              <Link
                href={`/invoices/${r.invoiceId}`}
                className="font-bold text-primary hover:underline tabular-nums"
              >
                {r.invoiceNumber}
              </Link>
              {r.workOrderNumber && (
                <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground font-mono" dir="ltr">
                  <ClipboardList aria-hidden className="size-3" />
                  #{r.workOrderNumber}
                </span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "netSaleAmount",
        header: "صافي البيع",
        meta: { kind: "money" },
        cell: ({ row }) => (
          <span className="tabular-nums">{fmtAr(row.original.netSaleAmount)}</span>
        ),
      },
      {
        id: "materialsCost",
        header: "تكلفة المواد",
        meta: { kind: "money" },
        accessorFn: (r) => r.materialsCost ?? "0.00",
        cell: ({ row }) => {
          const r = row.original;
          if (r.materialsCost == null) {
            return <span className="text-muted-foreground">—</span>;
          }
          return <span className="tabular-nums">{fmtAr(r.materialsCost)}</span>;
        },
      },
      {
        id: "invoiceCostTotal",
        header: "إجمالي التكلفة",
        meta: { kind: "money" },
        accessorFn: (r) => deriveTotalCost(r),
        cell: ({ row }) => {
          const r = row.original;
          const totalCost = deriveTotalCost(r);
          return (
            <div className="flex flex-col items-end gap-0.5">
              <span className="tabular-nums">{fmtAr(totalCost)}</span>
              {r.historicalCostStatus === "UNATTESTED_ZERO_COST" && (
                <span className="inline-flex items-center gap-1 text-[10px] text-destructive font-semibold">
                  <TriangleAlert aria-hidden className="size-3" />
                  غير موثّقة
                </span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "realizedProfit",
        header: "الربح المحقق",
        meta: { kind: "money" },
        cell: ({ row }) => (
          <span className="tabular-nums font-semibold">
            {fmtAr(row.original.realizedProfit)}
          </span>
        ),
      },
      {
        accessorKey: "allocatedAmount",
        header: "الصدقة",
        meta: { kind: "money" },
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
        meta: { kind: "money" },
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

  return (
    <DataTable
      embedded
      bounded={false}
      searchable={false}
      columns={columns}
      data={rows}
      loading={loading}
      externalFiltersActive={externalFiltersActive}
      emptyText="لا توجد فواتير مسجلة في صندوق الصدقة لهذا الشهر بعد."
      mobileCardRenderer={(row) => {
        const retained = D(row.realizedProfit).minus(D(row.allocatedAmount));
        const totalCost = deriveTotalCost(row);
        return (
          <div className="rounded-lg border bg-card p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Link
                  href={`/invoices/${row.invoiceId}`}
                  className="font-bold text-sm text-primary hover:underline tabular-nums"
                >
                  {row.invoiceNumber}
                </Link>
                {row.workOrderNumber && (
                  <span className="text-[10px] font-mono text-muted-foreground" dir="ltr">
                    #{row.workOrderNumber}
                  </span>
                )}
              </div>
              <Badge
                variant={
                  row.status === "ELIGIBLE_ACCRUED" ? "default" : "secondary"
                }
              >
                {sadaqahAllocationStatusCompact(row.status)}
              </Badge>
            </div>
            {row.historicalCostStatus === "UNATTESTED_ZERO_COST" && (
              <div className="inline-flex items-center gap-1 rounded border border-destructive/30 bg-destructive/5 px-2 py-0.5 text-[11px] text-destructive">
                <TriangleAlert aria-hidden className="size-3" />
                <span>تكلفة مواد غير موثّقة تاريخياً</span>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2 pt-1 border-t">
              <div>
                <span className="text-muted-foreground">صافي البيع: </span>
                <strong className="tabular-nums">{fmtAr(row.netSaleAmount)}</strong>
              </div>
              <div>
                <span className="text-muted-foreground">إجمالي التكلفة: </span>
                <strong className="tabular-nums">{fmtAr(totalCost)}</strong>
              </div>
              {row.materialsCost != null && (
                <div>
                  <span className="text-muted-foreground">تكلفة المواد: </span>
                  <strong className="tabular-nums">{fmtAr(row.materialsCost)}</strong>
                </div>
              )}
              <div>
                <span className="text-muted-foreground">الربح: </span>
                <strong className="tabular-nums">{fmtAr(row.realizedProfit)}</strong>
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
  );
}
