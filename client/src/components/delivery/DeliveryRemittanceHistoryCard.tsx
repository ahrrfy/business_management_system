import { useMemo } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { FileCheck2, Printer } from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { Button } from "@/components/ui/button";
import { D, fmt, round2 } from "@/lib/money";
import { fmtDateTime } from "@/lib/date";
import { cn } from "@/lib/utils";
import type { RouterOutputs } from "@/lib/trpc";
import type { TenderBreakdownLeg } from "@shared/tenderBreakdown";
import { printRemittanceReceipt } from "@/components/delivery/printRemittanceReceipt";

export type RemittanceRow = RouterOutputs["delivery"]["remittances"][number];

type ExtendedRemittanceFields = {
  deductionsTotal?: string | null;
  feeTopupPaid?: string | null;
  cashRemitted?: string | null;
  cardRemitted?: string | null;
  cardReference?: string | null;
  paymentMethod?: string | null;
  cashBucket?: string | null;
  payments?: readonly TenderBreakdownLeg[];
};

export function DeliveryRemittanceHistoryCard({
  partyName,
  remittances,
}: {
  partyName: string;
  remittances: {
    data?: RemittanceRow[];
    isLoading?: boolean;
    isError?: boolean;
    error?: { message?: string } | null;
    refetch: () => void;
  };
}) {
  const remittanceColumns = useMemo<ColumnDef<RemittanceRow, unknown>[]>(
    () => [
      {
        id: "remittanceNumber",
        header: "رقم السند",
        accessorFn: (r) => r.remittanceNumber ?? "—",
        meta: { kind: "code" },
        cell: ({ row }) => {
          const reversed = Boolean(row.original.isReversed);
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={cn("font-mono", reversed && "line-through text-muted-foreground")}>
                {row.original.remittanceNumber ?? "—"}
              </span>
              {reversed && (
                <span className="rounded border border-destructive/35 bg-destructive/10 px-1.5 py-0.5 text-2xs font-bold text-destructive">
                  معكوس
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: "companyStatementNumber",
        header: "كشف الشركة",
        accessorFn: (r) => r.companyStatementNumber ?? "—",
        meta: { kind: "code" },
        cell: ({ row }) => (
          <span className="font-mono text-xs">{row.original.companyStatementNumber || "—"}</span>
        ),
      },
      {
        id: "receivedAt",
        header: "التاريخ",
        accessorFn: (r) => fmtDateTime(r.receivedAt as unknown as string),
        meta: { kind: "datetime", align: "start" },
        cell: ({ row }) => <span className="text-2xs text-muted-foreground">{fmtDateTime(row.original.receivedAt as unknown as string)}</span>,
      },
      { id: "collectedTotal", header: "إجمالي التحصيل", accessorFn: (r) => fmt(r.collectedTotal), meta: { kind: "money" }, cell: ({ row }) => fmt(row.original.collectedTotal) },
      {
        id: "feesTotal",
        header: "أجور واستقطاعات",
        accessorFn: (r) => {
          const ext = r as RemittanceRow & ExtendedRemittanceFields;
          const totalDed = round2(D(r.feesTotal ?? 0).plus(D(ext.deductionsTotal ?? 0)));
          return totalDed.gt(0) ? fmt(totalDed.toFixed(2)) : "—";
        },
        meta: { kind: "money" },
        cell: ({ row }) => {
          const ext = row.original as RemittanceRow & ExtendedRemittanceFields;
          const totalDed = round2(
            D(row.original.feesTotal ?? 0).plus(D(ext.deductionsTotal ?? 0)),
          );
          return (
            <span className="tabular-nums text-muted-foreground">
              {totalDed.gt(0) ? fmt(totalDed.toFixed(2)) : "—"}
            </span>
          );
        },
      },
      {
        id: "netRemitted",
        header: "صافي التوريد",
        accessorFn: (r) => fmt(r.netRemitted),
        meta: { kind: "money" },
        cell: ({ row }) => {
          const reversed = Boolean(row.original.isReversed);
          const netD = round2(D(row.original.netRemitted ?? 0));
          const cashD =
            row.original.cashReceived != null
              ? round2(D(row.original.cashReceived))
              : netD;
          const cardD = round2(D(Math.max(0, netD.minus(cashD).toNumber())));
          const tenderBadge =
            netD.gt(0) && cardD.gt(0)
              ? cashD.gt(0)
                ? "مقسّم (نقدي + بطاقة)"
                : "بطاقة"
              : null;
          return (
            <div className="space-y-0.5">
              <span className={cn("font-bold", reversed ? "line-through text-muted-foreground" : "text-money-positive")}>
                {fmt(row.original.netRemitted)}
              </span>
              {tenderBadge && (
                <span className="block text-2xs font-medium text-muted-foreground">
                  {tenderBadge}
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: "shortfallTotal",
        header: "العجز",
        accessorFn: (r) => (Number(r.shortfallTotal) > 0 ? fmt(r.shortfallTotal) : "—"),
        meta: { kind: "money" },
        cell: ({ row }) => (
          <span className="text-destructive">{Number(row.original.shortfallTotal) > 0 ? fmt(row.original.shortfallTotal) : "—"}</span>
        ),
      },
      {
        id: "receivedByName",
        header: "المستلم",
        accessorFn: (r) => r.receivedByName ?? "—",
        meta: { kind: "actor" },
        cell: ({ row }) => <span className="text-2xs">{row.original.receivedByName ?? "—"}</span>,
      },
      {
        id: "print",
        header: "المستند",
        enableSorting: false,
        cell: ({ row }) => {
          const ext = row.original as RemittanceRow & ExtendedRemittanceFields;
          const reversed = Boolean(row.original.isReversed);
          return (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2 text-xs"
              disabled={!row.original.remittanceNumber}
              title={
                row.original.remittanceNumber
                  ? "إعادة طباعة لقطة سند التوريد"
                  : "لا يوجد رقم سند قابل للطباعة"
              }
              onClick={() =>
                printRemittanceReceipt(partyName, {
                  remittanceNumber: row.original.remittanceNumber,
                  companyStatementNumber: row.original.companyStatementNumber,
                  isReversed: reversed,
                  collectedTotal: row.original.collectedTotal,
                  feesTotal: row.original.feesTotal,
                  deductionsTotal: ext.deductionsTotal,
                  feeTopupPaid: ext.feeTopupPaid,
                  netRemitted: row.original.netRemitted,
                  shortfallTotal: row.original.shortfallTotal,
                  cashReceived: row.original.cashReceived,
                  cashRemitted: ext.cashRemitted,
                  cardRemitted: ext.cardRemitted,
                  cardReference: ext.cardReference,
                  paymentMethod: ext.paymentMethod,
                  cashBucket: ext.cashBucket,
                  payments: ext.payments,
                  receivedAt: row.original.receivedAt as unknown as string,
                  branchId: row.original.branchId,
                  shiftId: row.original.shiftId,
                  receivedByName: row.original.receivedByName,
                  copy: { kind: "REPRINT", reason: "طلب إعادة طباعة من سجل التوريدات" },
                })
              }
            >
              <Printer aria-hidden className="size-3.5" />
              إعادة طباعة
            </Button>
          );
        },
      },
    ],
    [partyName],
  );

  const rows = remittances.data ?? [];
  if (rows.length === 0) return null;

  return (
    <div className="rounded-xl border bg-card">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <span className="inline-flex items-center gap-2 text-sm font-bold">
          <FileCheck2 aria-hidden className="size-4 text-primary" />
          سجل توريدات {partyName} (آخر {rows.length})
        </span>
      </div>
      <DataTable<RemittanceRow>
        columns={remittanceColumns}
        data={rows}
        embedded
        searchable={false}
        pageSize={Infinity}
        loading={!!remittances.isLoading}
        errorState={{ isError: Boolean(remittances.isError), message: remittances.error?.message, onRetry: () => void remittances.refetch() }}
        emptyText="لا توريدات سابقة لهذه الجهة."
      />
    </div>
  );
}
