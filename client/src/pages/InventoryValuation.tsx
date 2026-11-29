// تقييم المخزون بالتكلفة حسب الفئة — قيمة الرصيد الحالي مجمّعةً (للقراءة فقط).
// عرض + تصدير Excel + طباعة A4 (ReportShell + printReportDoc). فلتر فرع.
// ⚠️ القيمة بالتكلفة (آخر تكلفة، قرار المالك)؛ الكمية بالوحدة الأساس.
import { useMemo, useState } from "react";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { FilterField } from "@/components/list";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

import { D, fmtAr, fmtInt, formatQuantity } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";

type Row = RouterOutputs["reports"]["inventoryValuation"]["rows"][number];
type HistoricalBranchRow = {
  branchId: number;
  branchName: string;
  stockValue: string;
  inTransitValue: string;
  totalValue: string;
};

const NOTE =
  "التقييم بالتكلفة الحالية المحفوظة لكل وحدة أساس. المجموع المالي يشمل البضاعة المملوكة بالطريق، والأمانة إفصاح خارجه. العدد والكمية في الإجماليات للرصيد المستقر فقط.";

export default function InventoryValuation() {
  const me = trpc.auth.me.useQuery();
  const [branchId, setBranchId] = useState<number | "">("");
  const [asOfDate, setAsOfDate] = useState<string>("");
  const branches = trpc.branches.list.useQuery();
  const effectiveBranchId = resolveScopedBranchFilter(me.data, branchId);
  const isHistorical = Boolean(asOfDate);
  const q = trpc.reports.inventoryValuation.useQuery(
    { branchId: effectiveBranchId },
    { enabled: me.data != null && !isHistorical },
  );
  const histQ = trpc.reports.inventoryValuationAt.useQuery(
    { cutoffDate: asOfDate, branchId: effectiveBranchId },
    { enabled: me.data != null && isHistorical },
  );

  const rows = q.data?.rows ?? [];
  const totals = q.data?.totals;
  const inTransit = q.data?.inTransit;
  const consignment = q.data?.consignment;
  const stockValue = D(totals?.totalValue ?? 0).minus(inTransit?.totalValue ?? 0).toFixed(2);
  const disclosureRows = [
    ...(inTransit ? [{ categoryId: null, categoryName: "بضاعة مملوكة بالطريق", ...inTransit, scope: "ضمن أصول المخزون" }] : []),
    ...(consignment ? [{ categoryId: null, categoryName: "بضاعة أمانة — إفصاح", ...consignment, scope: "خارج أصول المخزون" }] : []),
  ];
  const exportData = [...rows.map((row) => ({ ...row, scope: "رصيد مملوك مستقر" })), ...disclosureRows];

  const branchNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const b of branches.data ?? []) map.set(Number(b.id), b.name);
    return map;
  }, [branches.data]);

  const historicalRows = useMemo<HistoricalBranchRow[]>(() => {
    if (!histQ.data) return [];
    return histQ.data.branches.map((b) => {
      const sv = D(b.value ?? 0);
      const tv = D(b.inTransitValue ?? 0);
      return {
        branchId: b.branchId,
        branchName: branchNameMap.get(Number(b.branchId)) ?? `فرع #${b.branchId}`,
        stockValue: sv.toFixed(2),
        inTransitValue: tv.toFixed(2),
        totalValue: sv.plus(tv).toFixed(2),
      };
    });
  }, [histQ.data, branchNameMap]);

  const histSourceNote = histQ.data
    ? histQ.data.source === "SNAPSHOT"
      ? `لقطة فترة مقفلة معتمدة كما في ${histQ.data.cutoffDate}`
      : `تقدير بالرصيد الحي الحالي لعدم وجود لقطة اقفال محفوظة لتاريخ ${histQ.data.cutoffDate}`
    : "";

  const kpis: KpiItem[] = isHistorical
    ? histQ.data
      ? [
          { label: "رصيد المخازن المستقر", value: fmtAr(histQ.data.stockValue), tone: "info" },
          { label: "بضاعة مملوكة بالطريق", value: fmtAr(histQ.data.inTransitValue) },
          { label: "إجمالي قيمة المخزون", value: fmtAr(histQ.data.totalValue), tone: "positive" },
        ]
      : []
    : totals
      ? [
          { label: "عدد المنتجات", value: totals.items, tone: "info" },
          { label: "إجمالي الكمية", value: formatQuantity(totals.totalQty) },
          { label: "إجمالي القيمة (بالتكلفة)", value: fmtAr(totals.totalValue), tone: "positive" },
        ]
      : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");
  const activeDataReady = isHistorical ? Boolean(histQ.data) : Boolean(q.data);

  function onExport() {
    if (isHistorical && histQ.data) {
      exportRows(historicalRows, {
        filename: `تقييم-المخزون-${asOfDate}${effectiveBranchId ? `-${branchLabel}` : ""}`,
        columns: [
          { key: "branchName", header: "الفرع" },
          { key: "stockValue", header: "الرصيد المستقر", map: (r) => Number(r.stockValue) },
          { key: "inTransitValue", header: "البضاعة بالطريق", map: (r) => Number(r.inTransitValue) },
          { key: "totalValue", header: "اجمالي القيمة", map: (r) => Number(r.totalValue) },
        ],
        meta: [
          { label: "كما في تاريخ", value: asOfDate },
          { label: "مصدر التقييم", value: histSourceNote },
          { label: "الفرع", value: branchLabel },
        ],
        totalsRow: {
          branchName: "الاجمالي",
          stockValue: Number(histQ.data.stockValue),
          inTransitValue: Number(histQ.data.inTransitValue),
          totalValue: Number(histQ.data.totalValue),
        },
      });
      return;
    }
    exportRows(exportData, {
      filename: `تقييم-المخزون${effectiveBranchId ? `-${branchLabel}` : ""}`,
      columns: [
        { key: "categoryName", header: "الفئة" },
        { key: "scope", header: "نطاق القيمة" },
        { key: "items", header: "عدد المنتجات", map: (r) => r.items },
        { key: "totalQty", header: "إجمالي الكمية", map: (r) => r.totalQty },
        { key: "totalValue", header: "القيمة بالتكلفة", map: (r) => Number(r.totalValue) },
      ],
      meta: [{ label: "أساس التقرير", value: NOTE }, { label: "الفرع", value: branchLabel }],
      totalsRow: totals ? { categoryName: "أصول المخزون — تشمل الطريق وتستثني الأمانة", totalValue: Number(totals.totalValue) } : undefined,
    });
  }

  function onPrint() {
    if (isHistorical && histQ.data) {
      printReportDoc({
        title: "تقييم المخزون كما في تاريخ",
        headerExtra: [
          { label: "كما في", value: fmtDate(asOfDate) },
          { label: "الفرع", value: branchLabel },
          { label: "المصدر", value: histQ.data.source === "SNAPSHOT" ? "لقطة مقفلة" : "رصيد حي" },
        ],
        note: histSourceNote,
        columns: [
          { key: "branch", label: "الفرع" },
          { key: "stock", label: "الرصيد المستقر", align: "left" },
          { key: "transit", label: "البضاعة بالطريق", align: "left" },
          { key: "total", label: "الاجمالي", align: "left" },
        ],
        rows: historicalRows.map((r) => ({
          branch: r.branchName,
          stock: fmtAr(r.stockValue),
          transit: fmtAr(r.inTransitValue),
          total: fmtAr(r.totalValue),
        })),
        summary: [
          { label: "رصيد المخازن المستقر", value: fmtAr(histQ.data.stockValue) },
          { label: "بضاعة مملوكة بالطريق", value: fmtAr(histQ.data.inTransitValue) },
          { label: "اجمالي القيمة", value: fmtAr(histQ.data.totalValue), large: true, bold: true },
        ],
      });
      return;
    }
    printReportDoc({
      title: "تقييم المخزون بالتكلفة",
      headerExtra: [
        { label: "كما في", value: fmtDate(new Date()) },
        { label: "الفرع", value: branchLabel },
      ],
      note: NOTE,
      columns: [
        { key: "category", label: "الفئة" },
        { key: "items", label: "عدد المنتجات", align: "left" },
        { key: "qty", label: "إجمالي الكمية", align: "left" },
        { key: "value", label: "القيمة بالتكلفة", align: "left" },
      ],
      rows: exportData.map((r) => ({
        category: `${r.categoryName} — ${r.scope}`,
        items: String(r.items),
        qty: formatQuantity(r.totalQty),
        value: fmtAr(r.totalValue),
      })),
      summary: totals
        ? [
            { label: "عدد المنتجات", value: String(totals.items) },
            { label: "إجمالي الكمية", value: formatQuantity(totals.totalQty) },
            { label: "إجمالي القيمة (بالتكلفة)", value: fmtAr(totals.totalValue), large: true, bold: true },
          ]
        : undefined,
    });
  }
  /** أعمدة تقييم المخزون + ذيل الإجماليات (دعم tfoot في DataTable). */
  const valuationColumns = useMemo<ColumnDef<Row, unknown>[]>(() => [
    {
      id: "categoryName", header: "الفئة",
      accessorFn: (r) => r.categoryName,
      footer: () => (totals ? "إجمالي الرصيد المستقر" : null),
      meta: { kind: "text", wrap: true },
    },
    {
      id: "items", header: "عدد المنتجات",
      accessorFn: (r) => Number(r.items),
      cell: ({ row }) => fmtInt(row.original.items),
      footer: () => (totals ? fmtInt(totals.items) : null),
      meta: { kind: "number" },
    },
    {
      id: "totalQty", header: "إجمالي الكمية",
      accessorFn: (r) => Number(r.totalQty),
      cell: ({ row }) => formatQuantity(row.original.totalQty),
      footer: () => (totals ? formatQuantity(totals.totalQty) : null),
      meta: { kind: "number" },
    },
    {
      id: "totalValue", header: "القيمة بالتكلفة",
      accessorFn: (r) => Number(r.totalValue),
      cell: ({ row }) => <span className="font-medium">{fmtAr(row.original.totalValue)}</span>,
      footer: () => (totals ? fmtAr(stockValue) : null),
      meta: { kind: "money" },
    },
  ], [totals, stockValue]);

  const historicalColumns = useMemo<ColumnDef<HistoricalBranchRow, unknown>[]>(() => [
    {
      id: "branchName",
      header: "الفرع",
      accessorFn: (r) => r.branchName,
      footer: () => (histQ.data ? "الاجمالي" : null),
      meta: { kind: "text", wrap: true },
    },
    {
      id: "stockValue",
      header: "الرصيد المستقر",
      accessorFn: (r) => Number(r.stockValue),
      cell: ({ row }) => fmtAr(row.original.stockValue),
      footer: () => (histQ.data ? fmtAr(histQ.data.stockValue) : null),
      meta: { kind: "money" },
    },
    {
      id: "inTransitValue",
      header: "البضاعة بالطريق",
      accessorFn: (r) => Number(r.inTransitValue),
      cell: ({ row }) => fmtAr(row.original.inTransitValue),
      footer: () => (histQ.data ? fmtAr(histQ.data.inTransitValue) : null),
      meta: { kind: "money" },
    },
    {
      id: "totalValue",
      header: "اجمالي القيمة",
      accessorFn: (r) => Number(r.totalValue),
      cell: ({ row }) => <span className="font-medium">{fmtAr(row.original.totalValue)}</span>,
      footer: () => (histQ.data ? fmtAr(histQ.data.totalValue) : null),
      meta: { kind: "money" },
    },
  ], [histQ.data]);

  return (
    <ReportShell
      title="تقييم المخزون بالتكلفة"
      description="قيمة الرصيد الحالي مجمّعةً حسب الفئة، او لقطة التقييم كما في تاريخ سابق."
      note={isHistorical && histSourceNote ? histSourceNote : NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!activeDataReady}
      printDisabled={!activeDataReady}
      filters={
        <>
          <FilterField label="الفرع">
            <ScopedBranchSelect
              user={me.data}
              branches={branches.data}
              value={branchId === "" ? "" : String(branchId)}
              onValueChange={(v) => setBranchId(v ? Number(v) : "")}
              allOptionLabel="الكل"
            />
          </FilterField>
          <FilterField label="التقييم كما في تاريخ">
            <div className="flex items-center gap-2">
              <Input
                type="date"
                dir="ltr"
                value={asOfDate}
                onChange={(e) => setAsOfDate(e.target.value)}
                className="h-9 w-44"
                aria-label="التقييم كما في تاريخ"
              />
              {asOfDate && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setAsOfDate("")}>
                  الحي الآن
                </Button>
              )}
            </div>
          </FilterField>
        </>
      }
    >
      {isHistorical ? (
        <>
          {histQ.data && (
            <div
              className={`rounded-md border px-3 py-2 text-xs ${
                histQ.data.source === "SNAPSHOT"
                  ? "bg-[var(--sem-info-bg)] text-[var(--sem-info)]"
                  : "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
              }`}
            >
              {histSourceNote}
            </div>
          )}
          <Card>
            <CardContent className="p-0">
              <DataTable
                columns={historicalColumns}
                data={historicalRows}
                loading={histQ.isLoading}
                searchable={false}
                errorState={{ isError: histQ.isError, message: "تعذر تحميل التقييم التاريخي.", onRetry: () => void histQ.refetch() }}
                emptyText="لا مخزون مسجل في هذا النطاق."
              />
            </CardContent>
          </Card>
        </>
      ) : (
        <>
          <Card>
            <CardContent className="p-0">
              <DataTable
                columns={valuationColumns}
                data={rows}
                loading={q.isLoading}
                searchable={false}
                errorState={{ isError: q.isError, message: "تعذّر تحميل التقرير.", onRetry: () => void q.refetch() }}
                emptyText="لا مخزون في هذا النطاق."
              />
            </CardContent>
          </Card>
          {q.data && (
            <Card>
              <CardContent className="space-y-3 py-4 text-sm">
                {disclosureRows.map((row) => (
                  <div key={row.scope} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 last:border-b-0 last:pb-0">
                    <div><span className="font-medium">{row.categoryName}</span><span className="ms-2 text-muted-foreground">{row.scope}</span></div>
                    <div className="text-muted-foreground">{fmtInt(row.items)} متغيّر · {formatQuantity(row.totalQty)} وحدة أساس · <span className="font-medium text-foreground">{fmtAr(row.totalValue)} د.ع</span></div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </ReportShell>
  );
}
