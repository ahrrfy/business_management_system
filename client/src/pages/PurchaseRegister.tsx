// سجلّ المشتريات — تفصيل بنود أوامر الشراء (مرآة السجلّ التفصيلي للمبيعات). عرض + تصدير + طباعة.
// المصدر: reports.purchaseRegister (كل البنود عدا الملغاة ضمن الفترة) — ترقيم صفحات بالخادم (limit/offset).
import { useMemo, useState } from "react";
import { ActorCell } from "@/components/data-table/ActorCell";
import { ATTRIBUTION_LABELS } from "@shared/uiContracts";
import { Link, useLocation } from "wouter";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, DEFAULT_PERIOD, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { DataTable } from "@/components/data-table/DataTable";
import { StackedEntityCell } from "@/components/data-table/StackedEntityCell";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtBaghdadDate } from "@/lib/date";
import { D, fmtAr, fmtInt, formatQuantity } from "@/lib/money";
import { exportRows } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { notify } from "@/lib/notify";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";

type Row = RouterOutputs["reports"]["purchaseRegister"]["rows"][number];
const PAGE = 200;
const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export default function PurchaseRegister() {
  const [, navigate] = useLocation();
  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [branchId, setBranchId] = useState<number | "">("");
  const [supplierId, setSupplierId] = useState<number | "">("");
  const [supplierQuery, setSupplierQuery] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [exporting, setExporting] = useState(false);

  const columns = useMemo<ColumnDef<Row, unknown>[]>(
    () => [
      { id: "orderDate", header: "التاريخ", accessorFn: (r) => r.orderDate, meta: { kind: "date" }, cell: ({ row }) => row.original.orderDate },
      {
        id: "supplierAndOrder",
        header: "المورّد / أمر الشراء",
        accessorFn: (r) => [r.supplierName, r.poNumber ?? (r.poId ? `#${r.poId}` : null)].filter(Boolean).join(" · "),
        meta: { width: "stacked" },
        cell: ({ row }) => (
          <StackedEntityCell
            primary={row.original.supplierName ?? "—"}
            primaryTitle={row.original.supplierName ?? undefined}
            secondary={row.original.poNumber ?? `#${row.original.poId}`}
            secondaryTitle="فتح أمر الشراء"
            onSecondaryClick={
              row.original.poId
                ? () => {
                    navigate(`/purchases/${row.original.poId}`);
                  }
                : undefined
            }
            copyValue={row.original.poNumber ?? (row.original.poId ? String(row.original.poId) : null)}
            copyTitle="نسخ رقم أمر الشراء"
          />
        ),
      },
      {
        id: "orderedByName",
        header: ATTRIBUTION_LABELS.performedBy,
        accessorFn: (r) => r.orderedByName ?? "",
        meta: { kind: "actor" },
        cell: ({ row }) => <ActorCell actor={{ name: row.original.orderedByName }} />,
      },
      { id: "productName", header: "المنتج", accessorFn: (r) => r.productName ?? "—", meta: { width: "wide" }, cell: ({ row }) => row.original.productName ?? "—" },
      {
        id: "quantityAndPrice",
        header: "الكمية / السعر",
        accessorFn: (r) => `${formatQuantity(r.quantity)} × ${fmtAr(r.unitPrice)}`,
        meta: { kind: "money" },
        sortDescFirst: true,
        sortingFn: (a, b) => D(a.original.quantity || 0).cmp(D(b.original.quantity || 0)),
        cell: ({ row }) => (
          <div className="flex flex-col items-end gap-0.5">
            <span className="font-semibold tabular-nums" dir="ltr">
              {formatQuantity(row.original.quantity)}
            </span>
            <span
              className="text-2xs text-muted-foreground tabular-nums"
              title={`سعر الوحدة: ${fmtAr(row.original.unitPrice)}`}
            >
              بسعر {fmtAr(row.original.unitPrice)}
            </span>
          </div>
        ),
      },
      { id: "total", header: "الإجمالي", accessorFn: (r) => fmtAr(r.total), meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.total) },
    ],
    [navigate],
  );
  const [printing, setPrinting] = useState(false);

  const dq = useDebouncedValue(query, 250);
  const dSupplierQuery = useDebouncedValue(supplierQuery.trim(), 200);
  const utils = trpc.useUtils();
  const branches = trpc.branches.list.useQuery();
  const suppliers = trpc.reports.suppliersIndex.useQuery(
    {
      q: dSupplierQuery || undefined,
      selectedId: supplierId ? Number(supplierId) : undefined,
      limit: 50,
    },
    { placeholderData: (prev) => prev },
  );
  const q = trpc.reports.purchaseRegister.useQuery({
    from: period.from,
    to: period.to,
    branchId: branchId ? Number(branchId) : undefined,
    supplierId: supplierId ? Number(supplierId) : undefined,
    q: dq.trim() || undefined,
    limit: PAGE,
    offset: page * PAGE,
  });

  const rows = q.data?.rows ?? [];
  const totals = q.data?.totals;
  const total = q.data?.total ?? 0;

  const kpis: KpiItem[] = totals
    ? [
        { label: "عدد البنود", value: total },
        { label: "الإجمالي", value: fmtAr(totals.amount), tone: "info" },
      ]
    : [];

  const periodLabel = `${period.from} — ${period.to}`;

  // إعادة ضبط الصفحة عند تغيّر الفلاتر.
  function changePeriod(p: PeriodValue) { setPeriod(p); setPage(0); }

  // فلتر الاستعلام الحالي (بلا limit/offset) — مشترك بين التصدير والطباعة (يبقى المطبوع مطابقاً للمُصدَّر).
  function currentFilter() {
    return {
      from: period.from,
      to: period.to,
      branchId: branchId ? Number(branchId) : undefined,
      supplierId: supplierId ? Number(supplierId) : undefined,
      q: dq.trim() || undefined,
    };
  }

  async function onExport() {
    setExporting(true);
    try {
      // جلب كل البنود المطابقة للفلاتر الحالية (لا الصفحة المعروضة فقط).
      const all = await fetchAllPaged<Row>(
        (offset, limit) =>
          utils.reports.purchaseRegister
            .fetch({ ...currentFilter(), limit, offset })
            .then((r) => ({ rows: (r.rows ?? []) as Row[], total: r.total })),
        { pageSize: 500 },
      );
      exportRows(all, {
        filename: `سجلّ-المشتريات-${period.from}-${period.to}`,
        columns: [
          { key: "orderDate", header: "التاريخ" },
          { key: "poNumber", header: "أمر الشراء", map: (r) => r.poNumber ?? `#${r.poId}` },
          { key: "supplierName", header: "المورّد", map: (r) => r.supplierName ?? "" },
          { key: "orderedByName", header: ATTRIBUTION_LABELS.performedBy, map: (r) => r.orderedByName ?? "" },
          { key: "productName", header: "المنتج", map: (r) => r.productName ?? "" },
          { key: "quantity", header: "الكمية", map: (r) => Number(r.quantity) },
          { key: "unitPrice", header: "سعر الوحدة", map: (r) => Number(r.unitPrice) },
          { key: "total", header: "الإجمالي", map: (r) => Number(r.total) },
        ],
      });
    } finally {
      setExporting(false);
    }
  }

  // كانت الطباعة تطبع الصفحة المعروضة فقط (limit=200) — الآن تجلب كل الصفحات المطابقة (نمط onExport).
  async function onPrint() {
    if (!reservePrintWindow()) {
      notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة وأعد المحاولة.");
      return;
    }
    setPrinting(true);
    try {
      const all = await fetchAllPaged<Row>(
        (offset, limit) =>
          utils.reports.purchaseRegister
            .fetch({ ...currentFilter(), limit, offset })
            .then((r) => ({ rows: (r.rows ?? []) as Row[], total: r.total })),
        { pageSize: 500 },
      );
      const ok = printReportDoc({
        title: "سجلّ المشتريات (تفصيل البنود)",
        orientation: "landscape",
        headerExtra: [
          { label: "الفترة", value: periodLabel },
          { label: "الفرع", value: branchId ? (branches.data?.find((b) => b.id === branchId)?.name ?? `فرع #${branchId}`) : "الكل" },
        ],
        columns: [
          { key: "date", label: "التاريخ" },
          { key: "po", label: "أمر الشراء" },
          { key: "supplier", label: "المورّد" },
          { key: "orderedBy", label: ATTRIBUTION_LABELS.performedBy },
          { key: "product", label: "المنتج" },
          { key: "qty", label: "الكمية", align: "left" },
          { key: "unitPrice", label: "سعر الوحدة", align: "left" },
          { key: "total", label: "الإجمالي", align: "left" },
        ],
        rows: all.map((r) => ({
          date: fmtBaghdadDate(r.orderDate),
          po: r.poNumber ?? `#${r.poId}`,
          supplier: r.supplierName ?? "—",
          orderedBy: r.orderedByName ?? "—",
          product: r.productName ?? "—",
          qty: formatQuantity(r.quantity),
          unitPrice: fmtAr(r.unitPrice),
          total: fmtAr(r.total),
        })),
        summary: totals
          ? [{ label: "إجمالي البنود", value: fmtAr(totals.amount), large: true, bold: true }]
          : undefined,
      });
      if (!ok) releaseReservedPrintWindow();
    } catch (e) {
      releaseReservedPrintWindow();
      notify.err(e);
    } finally {
      setPrinting(false);
    }
  }

  return (
    <ReportShell
      title="سجلّ المشتريات"
      description="بنود أوامر الشراء بالتفصيل مع الكميات والأسعار."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!total || exporting}
      printDisabled={!rows.length || printing}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <PeriodFilter value={period} onChange={changePeriod} />
          <div className="flex flex-col gap-1">
            <label htmlFor="purchase-reg-branch" className="text-2xs text-muted-foreground">الفرع</label>
            <AppSelect id="purchase-reg-branch" aria-label="الفرع" className="h-9" value={String(branchId)} onValueChange={(value) => { setBranchId(value ? Number(value) : ""); setPage(0); }}>
              <option value="">الكل</option>
              {branches.data?.map((b) => (<option key={b.id} value={b.id}>{b.name}</option>))}
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="purchase-reg-supplier" className="text-2xs text-muted-foreground">المورّد</label>
            <AppSelect
              id="purchase-reg-supplier"
              aria-label="المورّد"
              className="w-56"
              value={supplierId ? String(supplierId) : ""}
              onValueChange={(v) => { setSupplierId(v ? Number(v) : ""); setPage(0); }}
              placeholder="الكل"
              searchable
              searchPlaceholder="ابحث عن مورّد بالاسم أو الهاتف…"
              onSearchChange={setSupplierQuery}
            >
              <option value="">الكل</option>
              {suppliers.data?.map((s) => (
                <option key={s.id} value={s.id} data-search={s.phone ?? undefined}>
                  {s.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">بحث</label>
            <UnifiedSearchInput
              barcode={false}
              debounceMs={0}
              value={query}
              onChange={(val) => { setQuery(val); setPage(0); }}
              placeholder="رقم الأمر أو المورّد أو المنتج…"
              className="w-56"
            />
          </div>
        </div>
      }
    >
      <Card>
        <CardContent className="p-0">
          {/* الترقيم خادميّ (limit/offset) ⇒ شريطٌ واحد داخل الجدول؛ الشريط المنفصل الذي كان
              تحت البطاقة حُذف كي لا يقفز ترقيمان بمقدارَين فتُتخطّى صفوفٌ صامتاً.
              والبحث في شريط الفلاتر أعلاه (يغذّي الاستعلام) ⇒ لا بحثَ داخليّ. */}
          <DataTable<Row>
            columns={columns}
            data={rows}
            searchable={false}
            externalFiltersActive={dq.trim() !== ""}
            loading={q.isLoading}
            errorState={{ isError: q.isError, message: "تعذّر تحميل التقرير.", onRetry: () => void q.refetch() }}
            emptyText="لا بنود مشتريات في هذا النطاق."
            serverPagination={{ page, onPageChange: setPage, pageSize: PAGE, total, isFetching: q.isFetching }}
          />
        </CardContent>
      </Card>
    </ReportShell>
  );
}
