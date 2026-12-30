// تفصيل أعمار الذمم — فاتورةً بفاتورة (مدينة AR) / أمرَ شراء بأمر (دائنة AP).
// يكمّل تقريرَي الملخّص (أعمار الذمم المدينة/الدائنة): بدل تجميع كل عميل/مورد في صفّ، يسرد
// كل مستندٍ مستحقّ منفرداً بعدد أيّام تأخّره وشريحته ومتبقّيه — مرتّباً من الأقدم تأخّراً.
// عرض + KPIs بالشرائح + تصدير Excel + طباعة A4 (ReportShell + printReportDoc).
import { useMemo, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Link, useLocation } from "wouter";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { AR_AGING_LEGACY_BASIS } from "@/lib/agingOutput";
import { Card, CardContent } from "@/components/ui/card";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { DataTable } from "@/components/data-table/DataTable";
import { StackedEntityCell } from "@/components/data-table/StackedEntityCell";
import type { ColumnDef } from "@tanstack/react-table";
import { D, fmtAr } from "@/lib/money";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { AGING_SIDE_LABELS } from "@shared/terms";

type Side = "AR" | "AP";
type Row = RouterOutputs["reports"]["arApAgingDetail"]["rows"][number];


const SIDE_LABEL: Record<Side, string> = AGING_SIDE_LABELS;

const BUCKET_CLS: Record<string, string> = {
  "0-30": "badge-status-active",
  "31-60": "badge-stock-low",
  "61-90": "badge-stock-low",
  "90+": "badge-stock-out",
};

const BUCKET_OPTIONS = ["0-30", "31-60", "61-90", "90+"];

export default function ArApAgingDetail() {
  const [, navigate] = useLocation();
  const [side, setSide] = useState<Side>("AR");
  const [branchId, setBranchId] = useState<number | "">("");
  // فلتر الشريحة العمرية + البحث النصّي — عميليّان بحتان (كل الصفوف مُحمَّلة أصلاً بلا ترقيم خادميّ).
  const [bucket, setBucket] = useState("");
  const [query, setQuery] = useState("");

  const branches = trpc.branches.list.useQuery();
  const q = trpc.reports.arApAgingDetail.useQuery({
    side,
    branchId: branchId ? Number(branchId) : undefined,
  });

  const allRows = q.data?.rows ?? [];
  const totals = q.data?.totals;
  const isAR = side === "AR";

  const rows = useMemo(() => {
    const qq = query.toLowerCase();
    return allRows.filter((r) => {
      if (bucket && r.bucket !== bucket) return false;
      if (qq && !r.partyName.toLowerCase().includes(qq) && !r.number.toLowerCase().includes(qq)) return false;
      return true;
    });
  }, [allRows, bucket, query]);

  const clientFiltersActive = bucket !== "" || query !== "";

  const displayTotals = useMemo(() => {
    if (!totals) return undefined;
    if (!clientFiltersActive) return totals;
    let d0_30 = D(0), d31_60 = D(0), d61_90 = D(0), d91p = D(0), unpaid = D(0);
    for (const r of rows) {
      const u = D(r.unpaid || 0);
      unpaid = unpaid.plus(u);
      if (r.bucket === "0-30") d0_30 = d0_30.plus(u);
      else if (r.bucket === "31-60") d31_60 = d31_60.plus(u);
      else if (r.bucket === "61-90") d61_90 = d61_90.plus(u);
      else d91p = d91p.plus(u);
    }
    return {
      count: rows.length,
      d0_30: d0_30.toFixed(2),
      d31_60: d31_60.toFixed(2),
      d61_90: d61_90.toFixed(2),
      d91p: d91p.toFixed(2),
      unpaid: unpaid.toFixed(2),
      unallocatedCredit: totals.unallocatedCredit,
    };
  }, [totals, clientFiltersActive, rows]);

  const kpis: KpiItem[] = displayTotals
    ? [
        { label: "0–30 يوم", value: fmtAr(displayTotals.d0_30), tone: "positive" },
        { label: "31–60 يوم", value: fmtAr(displayTotals.d31_60), tone: "warning" },
        { label: "61–90 يوم", value: fmtAr(displayTotals.d61_90), tone: "warning" },
        { label: "أكثر من 90", value: fmtAr(displayTotals.d91p), tone: "negative" },
        { label: `الصافي المعروض (${displayTotals.count})`, value: fmtAr(displayTotals.unpaid), tone: "info" },
        { label: "دفعات غير مخصصة (رصيد دائن)", value: fmtAr(displayTotals.unallocatedCredit), tone: "info" },
      ]
    : [];

  const branchLabel = useMemo(
    () => (branchId ? branches.data?.find((b) => b.id === branchId)?.name ?? String(branchId) : "الكل"),
    [branchId, branches.data],
  );

  const columns = useMemo<ColumnDef<Row, unknown>[]>(
    () => [
      {
        id: "partyAndDocument",
        header: isAR ? "العميل / الفاتورة" : "المورد / أمر الشراء",
        accessorFn: (r) => [r.partyName, r.number].filter(Boolean).join(" · "),
        meta: { width: "stacked" },
        cell: ({ row }) => (
          <StackedEntityCell
            primary={row.original.partyName}
            primaryTitle={row.original.partyName}
            secondary={row.original.number}
            secondaryTitle={isAR ? "فتح الفاتورة" : "فتح أمر الشراء"}
            onSecondaryClick={() => {
              navigate(row.original.documentType === "FULFILLMENT_CHARGE"
                ? "/delivery?tab=fulfillment"
                : isAR ? `/invoices/${row.original.id}` : `/purchases/${row.original.id}`);
            }}
            copyValue={row.original.number}
            copyTitle={isAR ? "نسخ رقم الفاتورة" : "نسخ رقم أمر الشراء"}
          />
        ),
      },
      {
        id: "dateAndDue",
        header: "التاريخ / الاستحقاق",
        accessorFn: (r) =>
          [r.date, r.dueDate, r.daysOverdue ? `تأخر ${r.daysOverdue} يوم` : null].filter(Boolean).join(" · "),
        meta: { width: "date" },
        sortDescFirst: true,
        sortingFn: (a, b) => a.original.date.localeCompare(b.original.date),
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-0.5 text-xs">
            <span className="font-mono tabular-nums"><bdi dir="ltr">{row.original.date}</bdi></span>
            <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
              {row.original.dueDate && (
                <span title="تاريخ الاستحقاق">
                  استحقاق: <span className="font-mono tabular-nums"><bdi dir="ltr">{row.original.dueDate}</bdi></span>
                </span>
              )}
              {row.original.daysOverdue > 0 && (
                <span className="font-medium text-money-negative" title="أيام التأخر">
                  ({row.original.daysOverdue} يوم)
                </span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: "bucket",
        header: "الشريحة",
        accessorFn: (r) => r.bucket,
        meta: { kind: "status" },
        cell: ({ row }) => (
          <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${BUCKET_CLS[row.original.bucket] ?? "bg-muted text-muted-foreground"}`}>
            {row.original.bucket}
          </span>
        ),
      },
      {
        id: "unpaid",
        header: "المتبقّي",
        accessorFn: (r) => fmtAr(r.unpaid),
        meta: { kind: "money" },
        cell: ({ row }) => <span className="font-semibold">{fmtAr(row.original.unpaid)}</span>,
      },
    ],
    [isAR, navigate],
  );

  function onExport() {
    exportRows(rows, {
      filename: `تفصيل-أعمار-${isAR ? "الذمم-المدينة" : "الذمم-الدائنة"}`,
      meta: [
        ...(isAR ? [{ label: "أساس الرصيد القديم", value: AR_AGING_LEGACY_BASIS }] : []),
        { label: "أساس العرض", value: "صافي الأعمار بعد التخصيصات المعتمدة وخصم الدفعات غير المخصصة من الأقدم عرضياً دون تعديل المستندات" },
        { label: "دفعات غير مخصصة (رصيد دائن)", value: fmtAr(totals?.unallocatedCredit ?? "0") },
      ],
      columns: [
        { key: "number", header: isAR ? "رقم الفاتورة" : "رقم أمر الشراء" },
        { key: "partyName", header: isAR ? "العميل" : "المورد" },
        { key: "date", header: "التاريخ" },
        ...(isAR ? [{ key: "dueDate", header: "الاستحقاق", map: (r: Row) => r.dueDate ?? "" }] : []),
        { key: "daysOverdue", header: "أيام التأخّر", map: (r) => r.daysOverdue },
        { key: "bucket", header: "الشريحة" },
        { key: "unpaid", header: "المتبقي", map: (r) => D(r.unpaid).toNumber() },
      ],
    });
  }

  function onPrint() {
    printReportDoc({
      title: isAR ? "تفصيل أعمار الذمم المدينة" : "تفصيل أعمار الذمم الدائنة",
      note: `الصافي بعد التخصيصات المعتمدة وخصم الدفعات غير المخصصة من الأقدم عرضياً دون إنشاء تخصيص أو سند جديد. ${isAR ? AR_AGING_LEGACY_BASIS : ""}`,
      headerExtra: [
        { label: "النوع", value: SIDE_LABEL[side] },
        { label: "الفرع", value: branchLabel },
        ...(bucket ? [{ label: "الشريحة", value: bucket }] : []),
        ...(query.trim() ? [{ label: "البحث", value: query.trim() }] : []),
      ],
      columns: [
        { key: "number", label: isAR ? "رقم الفاتورة" : "رقم الأمر" },
        { key: "party", label: isAR ? "العميل" : "المورد" },
        { key: "date", label: "التاريخ" },
        { key: "days", label: "أيام التأخر", align: "left" },
        { key: "bucket", label: "الشريحة" },
        { key: "unpaid", label: "المتبقي", align: "left" },
      ],
      rows: rows.map((r) => ({
        number: r.number,
        party: r.partyName,
        date: r.date,
        days: String(r.daysOverdue),
        bucket: r.bucket,
        unpaid: fmtAr(r.unpaid),
      })),
      summary: displayTotals
        ? [
            { label: "0–30", value: fmtAr(displayTotals.d0_30) },
            { label: "31–60", value: fmtAr(displayTotals.d31_60) },
            { label: "61–90", value: fmtAr(displayTotals.d61_90) },
            { label: "+90", value: fmtAr(displayTotals.d91p) },
            { label: "إجمالي المتبقي", value: fmtAr(displayTotals.unpaid), large: true, bold: true },
            { label: "دفعات غير مخصصة (رصيد دائن)", value: fmtAr(displayTotals.unallocatedCredit) },
          ]
        : undefined,
    });
  }

  return (
    <ReportShell
      title="تفصيل أعمار الذمم"
      description="المستندات المستحقة منفردة بعدد أيام التأخر والشريحة العمرية والمبلغ المتبقي."
      note={`تُحفظ التخصيصات المعتمدة وتُخصم الدفعات غير المخصصة من الأقدم عرضاً دون تعديل رصيد المستند. ${isAR ? AR_AGING_LEGACY_BASIS : ""}`}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!rows.length}
      printDisabled={!rows.length}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="aging-detail-side" className="text-2xs text-muted-foreground">النوع</label>
            <AppSelect
              id="aging-detail-side"
              aria-label="النوع"
              className="h-9"
              value={side}
              onValueChange={(value) => setSide(value as Side)}
            >
              <option value="AR">مدينة — لنا عليهم</option>
              <option value="AP">دائنة — لهم علينا</option>
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="aging-detail-branch" className="text-2xs text-muted-foreground">الفرع</label>
            <AppSelect
              id="aging-detail-branch"
              aria-label="الفرع"
              className="h-9"
              value={String(branchId)}
              onValueChange={(value) => setBranchId(value ? Number(value) : "")}
            >
              <option value="">الكل</option>
              {branches.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="aging-detail-bucket" className="text-2xs text-muted-foreground">الشريحة العمرية</label>
            <AppSelect id="aging-detail-bucket" aria-label="الشريحة العمرية" className="h-9" value={bucket} onValueChange={(value) => setBucket(value)}>
              <option value="">الكل</option>
              {BUCKET_OPTIONS.map((b) => (<option key={b} value={b}>{b}</option>))}
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">بحث</label>
            <UnifiedSearchInput
              barcode={false}
              debounceMs={0}
              value={query}
              onChange={setQuery}
              placeholder={isAR ? "العميل أو رقم الفاتورة…" : "المورد أو رقم الأمر…"}
              className="h-9"
              wrapperClassName="w-56"
            />
          </div>
        </div>
      }
    >
      <Card>
        <CardContent className="p-0">
          <DataTable<Row>
            columns={columns}
            data={rows}
            /* البحث في شريط الفلاتر أعلاه (يغذّي rows) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={clientFiltersActive}
            loading={q.isLoading}
            errorState={{ isError: q.isError, message: q.error?.message, onRetry: () => q.refetch() }}
            emptyText="لا مستندات مستحقّة في هذا النطاق."
            emptyFilteredState="لا مستندات مطابقة للفلتر/البحث."
          />
        </CardContent>
      </Card>
    </ReportShell>
  );
}
