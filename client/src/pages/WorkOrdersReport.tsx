// تقرير طلبات خدمة العملاء — توزيع الحالات (كلها بما فيها الملغاة) + قنوات الاستلام + ربحية المُسلَّم.
// المصدر: reports.workOrdersReport. عرض + تصدير Excel (توزيع الحالات) + طباعة A4.
import { useMemo, useState } from "react";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, DEFAULT_PERIOD, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtAr } from "@/lib/money";
import { exportSheets } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { LoadingState, ErrorState } from "@/components/PageState";

const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const STATUS_CLS: Record<string, string> = {
  RECEIVED: "badge-status-pending",
  IN_PROGRESS: "badge-stock-low",
  READY: "badge-status-done",
  DELIVERED: "badge-status-active",
  CANCELLED: "badge-stock-out",
};

type WOR = RouterOutputs["reports"]["workOrdersReport"];
type StatusRow = WOR["statusDistribution"][number];
type ChannelRow = WOR["byChannel"][number];

/** جدولان مُضمَّنان في بطاقتَين تحملان عنوانَيهما — بلا بحثٍ ولا ترقيمٍ ولا شريطِ حالة. */
const EMBEDDED_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: Infinity } as const;

const channelColumns: ColumnDef<ChannelRow, unknown>[] = [
  { id: "channel", header: "القناة", accessorFn: (r) => r.label, cell: ({ row }) => row.original.label },
  { id: "count", header: "عدد الأوامر", accessorFn: (r) => r.count, meta: { kind: "number" }, cell: ({ row }) => row.original.count },
];

export default function WorkOrdersReport() {
  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [branchId, setBranchId] = useState<number | "">("");

  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const q = trpc.reports.workOrdersReport.useQuery({
    from: period.from,
    to: period.to,
    branchId: resolveScopedBranchFilter(me.data, branchId),
  });

  const statusRows = q.data?.statusDistribution ?? [];
  const channelRows = q.data?.byChannel ?? [];
  const delivered = q.data?.delivered;
  const totalCount = statusRows.reduce((acc, r) => acc + r.count, 0);
  const hasData = !!q.data && (totalCount > 0 || channelRows.length > 0);

  const kpis: KpiItem[] = delivered
    ? [
        { label: "أوامر مُسلَّمة", value: delivered.count, tone: "positive" },
        { label: "إيراد المُسلَّم", value: fmtAr(delivered.totalRevenue), tone: "info" },
        { label: "مجمل ربح الأشغال", value: fmtAr(delivered.grossProfit), tone: "positive" },
      ]
    : [];

  /* صفُّ الإجمالي كان في `<tbody>` فيُفرَز ويُبحَث كأنّه بيانات — صار `footer` في `<tfoot>`. */
  const statusColumns = useMemo<ColumnDef<StatusRow, unknown>[]>(
    () => [
      {
        id: "status",
        header: "الحالة",
        // التسمية العربية لا الرمز الخامّ: «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
        accessorFn: (r) => r.label,
        meta: { kind: "status" },
        footer: "الإجمالي",
        cell: ({ row }) => (
          <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[row.original.status] ?? "bg-muted"}`}>
            {row.original.label}
          </span>
        ),
      },
      {
        id: "count",
        header: "عدد الأوامر",
        accessorFn: (r) => r.count,
        meta: { kind: "number" },
        footer: () => totalCount,
        cell: ({ row }) => row.original.count,
      },
    ],
    [totalCount],
  );

  const periodLabel = `${period.from} — ${period.to}`;
  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  function onExport() {
    const meta = [
      { label: "الفترة", value: periodLabel },
      { label: "الفرع", value: branchLabel },
    ];
    const deliveredRows = delivered
      ? [
          { metric: "اوامر مسلمة", value: delivered.count },
          { metric: "ايراد المسلم (د.ع)", value: Number(delivered.totalRevenue) },
          { metric: "تكلفة المواد (د.ع)", value: Number(delivered.totalMaterials) },
          { metric: "تكلفة العمالة (د.ع)", value: Number(delivered.totalLabor) },
          { metric: "مجمل ربح الاشغال (د.ع)", value: Number(delivered.grossProfit) },
        ]
      : [];
    exportSheets(`تقرير-طلبات-خدمة-العملاء-${period.from}-${period.to}`, [
      {
        sheetName: "توزيع الحالات",
        title: "تقرير اوامر الشغل — توزيع الحالات",
        meta,
        columns: [
          { key: "label", header: "الحالة" },
          { key: "count", header: "عدد الاوامر" },
        ],
        rows: statusRows as unknown as Record<string, unknown>[],
        totalsRow: { label: "الاجمالي", count: totalCount },
      },
      {
        sheetName: "حسب القناة",
        title: "تقرير اوامر الشغل — التوزيع حسب القناة",
        meta,
        columns: [
          { key: "label", header: "القناة" },
          { key: "count", header: "عدد الاوامر" },
        ],
        rows: channelRows as unknown as Record<string, unknown>[],
      },
      ...(deliveredRows.length > 0
        ? [
            {
              sheetName: "ربحية المسلم",
              title: "تقرير اوامر الشغل — ايرادات وربحية الاوامر المسلمة",
              meta,
              columns: [
                { key: "metric", header: "البند" },
                { key: "value", header: "القيمة", money: true },
              ],
              rows: deliveredRows as unknown as Record<string, unknown>[],
            },
          ]
        : []),
    ]);
  }

  function onPrint() {
    printReportDoc({
      title: "تقرير أوامر الشغل",
      headerExtra: [
        { label: "الفترة", value: periodLabel },
        { label: "الفرع", value: branchLabel },
      ],
      columns: [
        { key: "status", label: "الحالة" },
        { key: "count", label: "عدد الأوامر", align: "left" },
      ],
      rows: statusRows.map((r) => ({ status: r.label, count: String(r.count) })),
      summary: delivered
        ? [
            { label: "إجمالي الأوامر", value: String(totalCount) },
            { label: "أوامر مُسلَّمة", value: String(delivered.count) },
            { label: "إيراد المُسلَّم", value: fmtAr(delivered.totalRevenue) },
            { label: "تكلفة المواد", value: fmtAr(delivered.totalMaterials) },
            { label: "تكلفة العمالة", value: fmtAr(delivered.totalLabor) },
            { label: "مجمل ربح الأشغال", value: fmtAr(delivered.grossProfit), large: true, bold: true },
          ]
        : undefined,
    });
  }

  return (
    <ReportShell
      title="تقرير أوامر الشغل"
      description="توزيع أوامر الشغل حسب الحالة وقناة الاستلام مع ربحية الأوامر المُسلَّمة."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!statusRows.length}
      printDisabled={!hasData}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <PeriodFilter value={period} onChange={setPeriod} />
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={String(branchId)}
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
              allOptionLabel="الكل"
            />
          </div>
        </div>
      }
    >
      {q.isLoading ? (
        <Card><CardContent><LoadingState /></CardContent></Card>
      ) : q.isError ? (
        <Card><CardContent><ErrorState message={q.error.message} onRetry={() => q.refetch()} /></CardContent></Card>
      ) : !hasData ? (
        <Card><CardContent><p className="p-8 text-center text-sm text-muted-foreground">لا طلبات خدمة في هذا النطاق.</p></CardContent></Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {/* توزيع الحالات */}
          <Card>
            <CardContent className="p-0">
              <div className="border-b px-4 py-3 text-sm font-medium">توزيع الحالات</div>
              <DataTable<StatusRow>
                {...EMBEDDED_TABLE}
                columns={statusColumns}
                data={statusRows}
                emptyText="لا حالات في هذا النطاق."
              />
            </CardContent>
          </Card>

          {/* قنوات الاستلام */}
          <Card>
            <CardContent className="p-0">
              <div className="border-b px-4 py-3 text-sm font-medium">قنوات الاستلام</div>
              <DataTable<ChannelRow>
                {...EMBEDDED_TABLE}
                columns={channelColumns}
                data={channelRows}
                emptyText="لا بيانات قنوات."
              />
            </CardContent>
          </Card>
        </div>
      )}
    </ReportShell>
  );
}
