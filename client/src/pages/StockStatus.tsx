import { INVENTORY_STOCK_STATUS_LABEL as STATUS_LABEL } from "@shared/inventoryTerms";
// حالة المخزون / إعادة الطلب — رصيد كل (متغيّر × فرع) مقابل حدّ إعادة الطلب minStock (للقراءة فقط).
// عرض + تصدير Excel + طباعة A4 (ReportShell + printReportDoc). فلتر فرع + مفتاح «التنبيهات فقط».
// الجدول عبر DataTable المشترك (فرز بنقرة + بحث + هيكل تحميل) — البيانات محلّية فالفرز كامل لا صفحيّ.
// الحالة: نفد (qty<=0) · منخفض (qty<=minStock و minStock>0) · طبيعي.
import { useMemo, useState } from "react";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { Link } from "wouter";
import { type ColumnDef } from "@tanstack/react-table";
import { ArrowUpRight, ListTree, X } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { DataTable } from "@/components/data-table/DataTable";
import { ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { fmtInt, formatQuantity } from "@/lib/money";
import { fmtDate } from "@/lib/date";

type Row = RouterOutputs["reports"]["stockStatus"]["rows"][number];
type StatusTab = "all" | "out" | "low" | "ok";


const STATUS_CLS: Record<string, string> = {
  out: "badge-stock-out",
  low: "badge-stock-low",
  ok: "bg-muted text-muted-foreground",
};
const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export default function StockStatus() {
  const [branchId, setBranchId] = useState<number | "">("");
  const [onlyAlerts, setOnlyAlerts] = useState(false);
  const [statusTab, setStatusTab] = useState<StatusTab>("all");
  // بطاقة منتج مباشرة: ?variantId= من رابطٍ عميق (شاشة المنتجات/بطاقة الصنف) يقصر العرض على
  // هذا الصنف عبر كل الفروع — بديلاً عن جدولٍ كاملٍ حين يريد المستخدم صنفاً واحداً بعينه.
  const [singleVariantId] = useState<number | null>(() => {
    const v = Number(new URLSearchParams(window.location.search).get("variantId"));
    return Number.isInteger(v) && v > 0 ? v : null;
  });
  const [showSingle, setShowSingle] = useState(() => singleVariantId != null);
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const effectiveBranchId = resolveScopedBranchFilter(me.data, branchId);
  const q = trpc.reports.stockStatus.useQuery({
    branchId: effectiveBranchId,
    onlyAlerts: onlyAlerts || undefined,
  });

  const allRows = q.data?.rows ?? [];
  const singleRow = showSingle && singleVariantId != null ? allRows.find((r) => r.variantId === singleVariantId) : undefined;
  const scopedRows = showSingle && singleVariantId != null ? allRows.filter((r) => r.variantId === singleVariantId) : allRows;
  const rows = statusTab === "all" ? scopedRows : scopedRows.filter((r) => r.status === statusTab);
  const totals = q.data?.totals;

  const kpis: KpiItem[] = totals
    ? [
        { label: "نفد من المخزون", value: fmtInt(totals.outCount), tone: "negative" },
        { label: "مخزون منخفض", value: fmtInt(totals.lowCount), tone: "warning" },
        { label: "عدد السطور", value: fmtInt(rows.length), tone: "info" },
      ]
    : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  // أعمدة DataTable — الكمية/الحدّ بفرزٍ رقميّ (accessorFn ⇒ Number لا فرز نصّيّ)، والحالة شارةٌ
  // ملوّنة بتوكنز المخزون (لا ألوان خام). البيانات محلّية ⇒ الفرز والبحث يشملان كل الصفوف.
  const cols = useMemo<ColumnDef<Row>[]>(
    () => [
      { header: "المنتج", accessorKey: "productName" },
      {
        header: "المتغيّر",
        accessorKey: "variantLabel",
        cell: ({ row }) => <span className="text-muted-foreground">{row.original.variantLabel}</span>,
      },
      {
        header: "الفرع",
        accessorKey: "branchName",
        cell: ({ row }) => <span className="text-muted-foreground">{row.original.branchName ?? "—"}</span>,
      },
      {
        id: "quantity",
        header: "الكمية",
        accessorFn: (r) => Number(r.quantity),
        cell: ({ row }) => (
          <span dir="ltr" className="tabular-nums">{formatQuantity(row.original.quantity)}</span>
        ),
      },
      {
        id: "minStock",
        header: "حدّ إعادة الطلب",
        accessorFn: (r) => Number(r.minStock),
        cell: ({ row }) => (
          <span dir="ltr" className="tabular-nums text-muted-foreground">{formatQuantity(row.original.minStock)}</span>
        ),
      },
      {
        header: "الحالة",
        accessorKey: "status",
        cell: ({ row }) => (
          <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[row.original.status] ?? "bg-muted"}`}>
            {STATUS_LABEL[row.original.status] ?? row.original.status}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex items-center gap-1">
            <Button
              asChild
              variant="ghost"
              size="sm"
              title="حركات المخزون لهذا الصنف"
              aria-label={`حركات المخزون للصنف ${row.original.productName}`}
            >
              <Link href={`/inventory-movements?variantId=${row.original.variantId}`}>
                <ArrowUpRight aria-hidden className="size-3.5" />
              </Link>
            </Button>
            <Button
              asChild
              variant="ghost"
              size="sm"
              title="بطاقة حركة الصنف"
              aria-label={`بطاقة حركة الصنف ${row.original.productName}`}
            >
              <Link href={`/reports/item-ledger?variantId=${row.original.variantId}`}>
                <ListTree aria-hidden className="size-3.5" />
              </Link>
            </Button>
          </div>
        ),
      },
    ],
    [],
  );

  function onExport() {
    exportRows(rows, {
      filename: `حالة-المخزون${onlyAlerts ? "-تنبيهات" : ""}${effectiveBranchId ? `-${branchLabel}` : ""}`,
      title: "حالة المخزون / اعادة الطلب",
      meta: [{ label: "الفرع", value: branchLabel }],
      columns: [
        { key: "productName", header: "المنتج" },
        { key: "variantLabel", header: "المتغيّر" },
        { key: "branchName", header: "الفرع", map: (r) => r.branchName ?? "" },
        { key: "quantity", header: "الكمية", map: (r) => formatQuantity(r.quantity) },
        { key: "minStock", header: "حدّ إعادة الطلب", map: (r) => formatQuantity(r.minStock) },
        { key: "status", header: "الحالة", map: (r) => STATUS_LABEL[r.status] ?? r.status },
      ],
    });
  }

  function onPrint() {
    printReportDoc({
      title: "حالة المخزون / إعادة الطلب",
      headerExtra: [
        { label: "كما في", value: fmtDate(new Date()) },
        { label: "الفرع", value: branchLabel },
        { label: "النطاق", value: onlyAlerts ? "التنبيهات فقط" : "الكل" },
      ],
      columns: [
        { key: "product", label: "المنتج" },
        { key: "variant", label: "المتغيّر" },
        { key: "branch", label: "الفرع" },
        { key: "qty", label: "الكمية", align: "left" },
        { key: "min", label: "حدّ إعادة الطلب", align: "left" },
        { key: "status", label: "الحالة" },
      ],
      rows: rows.map((r) => ({
        product: r.productName,
        variant: r.variantLabel,
        branch: r.branchName ?? "—",
        qty: formatQuantity(r.quantity),
        min: formatQuantity(r.minStock),
        status: STATUS_LABEL[r.status] ?? r.status,
      })),
      summary: totals
        ? [
            { label: "نفد من المخزون", value: `${fmtInt(totals.outCount)} صنف`, currency: false },
            { label: "مخزون منخفض", value: `${fmtInt(totals.lowCount)} صنف`, large: true, bold: true, currency: false },
          ]
        : undefined,
    });
  }

  return (
    <ReportShell
      title="حالة المخزون / إعادة الطلب"
      description="رصيد كل منتج مقابل حدّ إعادة الطلب مع تمييز النواقص."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!rows.length}
      printDisabled={!rows.length}
      filters={
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={String(branchId)}
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
              allOptionLabel="الكل"
            />
          </div>
          <label className="flex h-9 cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 rounded border-input"
              checked={onlyAlerts}
              onChange={(e) => setOnlyAlerts(e.target.checked)}
            />
            <span>التنبيهات فقط</span>
          </label>
          {/* فصل نفد/منخفض/طبيعي بوضوح — بدل قراءة عمود «الحالة» صفّاً صفّاً في جدولٍ طويل. */}
          <div
            role="tablist"
            aria-label="تصفية حالة المخزون"
            onKeyDown={(e) => {
              const keys: StatusTab[] = ["all", "out", "low", "ok"];
              const idx = keys.indexOf(statusTab);
              const nextIdx =
                e.key === "ArrowLeft"
                  ? (idx + 1) % keys.length
                  : e.key === "ArrowRight"
                    ? (idx - 1 + keys.length) % keys.length
                    : e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? keys.length - 1
                        : -1;
              if (nextIdx >= 0) {
                e.preventDefault();
                setStatusTab(keys[nextIdx]);
                const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                btns[nextIdx]?.focus();
              }
            }}
            className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {([
              ["all", "الكل"],
              ["out", "نفد"],
              ["low", "منخفض"],
              ["ok", "طبيعي"],
            ] as Array<[StatusTab, string]>).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                tabIndex={statusTab === key ? 0 : -1}
                aria-selected={statusTab === key}
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                onClick={() => setStatusTab(key)}
                className={`inline-flex min-h-7 shrink-0 items-center whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
                  statusTab === key
                    ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      }
    >
      {showSingle && singleVariantId != null && (
        <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          <span>
            عرض صنفٍ واحد فقط{singleRow ? `: ${singleRow.productName} — ${singleRow.variantLabel}` : ` (رقم ${singleVariantId})`} عبر كل الفروع.
          </span>
          <Button variant="ghost" size="sm" onClick={() => setShowSingle(false)}>
            <X aria-hidden className="size-3.5" /> إظهار الكل
          </Button>
        </div>
      )}
      {q.isError ? (
        <ErrorState message="تعذّر تحميل التقرير." onRetry={() => void q.refetch()} />
      ) : (
        <DataTable
          columns={cols}
          data={rows}
          loading={q.isLoading}
          emptyText={onlyAlerts ? "لا تنبيهات في هذا النطاق." : "لا مخزون في هذا النطاق."}
          searchPlaceholder="ابحث بالمنتج/المتغيّر…"
          pageSize={Infinity}
        />
      )}
    </ReportShell>
  );
}
