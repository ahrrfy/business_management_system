// تقييم المخزون بالتكلفة حسب الفئة — قيمة الرصيد الحالي مجمّعةً (للقراءة فقط).
// عرض + تصدير Excel + طباعة A4 (ReportShell + printReportDoc). فلتر فرع.
// ⚠️ القيمة بالتكلفة (آخر تكلفة، قرار المالك)؛ الكمية بالوحدة الأساس.
import { useState } from "react";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";
import { FilterField } from "@/components/list";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";

import { D, fmtAr, fmtInt, formatQuantity } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";

type Row = RouterOutputs["reports"]["inventoryValuation"]["rows"][number];

const NOTE =
  "التقييم بالتكلفة الحالية المحفوظة لكل وحدة أساس. المجموع المالي يشمل البضاعة المملوكة بالطريق، والأمانة إفصاح خارجه. العدد والكمية في الإجماليات للرصيد المستقر فقط.";

export default function InventoryValuation() {
  const me = trpc.auth.me.useQuery();
  const [branchId, setBranchId] = useState<number | "">("");
  const branches = trpc.branches.list.useQuery();
  const effectiveBranchId = resolveScopedBranchFilter(me.data, branchId);
  const q = trpc.reports.inventoryValuation.useQuery(
    { branchId: effectiveBranchId },
    { enabled: me.data != null },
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

  const kpis: KpiItem[] = totals
    ? [
        { label: "عدد المنتجات", value: totals.items, tone: "info" },
        { label: "إجمالي الكمية", value: formatQuantity(totals.totalQty) },
        { label: "إجمالي القيمة (بالتكلفة)", value: fmtAr(totals.totalValue), tone: "positive" },
      ]
    : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  function onExport() {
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

  return (
    <ReportShell
      title="تقييم المخزون بالتكلفة"
      description="قيمة الرصيد الحالي مجمّعةً حسب الفئة."
      note={NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!q.data}
      printDisabled={!q.data}
      filters={
        <FilterField label="الفرع">
          <ScopedBranchSelect
            user={me.data}
            branches={branches.data}
            value={branchId === "" ? "" : String(branchId)}
            onValueChange={(v) => setBranchId(v ? Number(v) : "")}
            allOptionLabel="الكل"
          />
        </FilterField>
      }
    >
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
    </ReportShell>
  );
}
