import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
/** كشف تشغيلي للمنتجات غير المعدودة — شاشة توجيه العمال والطباعة والتصدير. */
import { useDeferredValue, useEffect, useState } from "react";
import { FilterField } from "@/components/list";
import { AppSelect } from "@/components/ui/AppSelect";
import { Link, useParams } from "wouter";
import { Download, Printer, RefreshCw } from "lucide-react";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState, LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { fmtBaghdadDateTime } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { notify } from "@/lib/notify";
import { fmtInt } from "@/lib/money";
import { variantDisplayName, variantDescriptor } from "@shared/variantDisplay";

const PAGE = 250;

/** صفُّ الكشف — مشتقٌّ من عقد `stocktakes.remaining` فلا ينجرف عن الخادم. */
type RemainingRow = RouterOutputs["stocktakes"]["remaining"]["items"][number];

const remainingColumns: ColumnDef<RemainingRow, unknown>[] = [
  {
    id: "product",
    header: "المنتج",
    accessorFn: (r) => variantDisplayName(r),
    meta: { width: "wide" },
    cell: ({ row }) => (
      <>
        <p className="font-bold">{row.original.productName}</p>
        {variantDescriptor(row.original) && <p className="text-xs text-muted-foreground">{variantDescriptor(row.original)}</p>}
      </>
    ),
  },
  {
    id: "sku",
    header: "رمز الصنف / الباركود",
    accessorFn: (r) => `${r.sku}${r.barcode ? ` / ${r.barcode}` : ""}`,
    // kind: "code" يتكفّل بالخطّ الأحاديّ وعزل اتّجاه الأرقام ⇒ لا dir="ltr" ولا font-mono يدويّين.
    meta: { kind: "code" },
    cell: ({ row }) => (
      <div className="text-xs">
        <p>{row.original.sku}</p>
        <p className="text-muted-foreground">{row.original.barcode ?? "—"}</p>
      </div>
    ),
  },
  {
    id: "unit",
    header: "الوحدة",
    accessorFn: (r) => r.baseUnit ?? "—",
    cell: ({ row }) => row.original.baseUnit ?? "—",
  },
  {
    id: "assignment",
    header: "مجموعة التوجيه المقترحة",
    accessorFn: (r) => r.assignmentName,
    cell: ({ row }) => <span className="font-semibold">{row.original.assignmentName}</span>,
  },
  {
    id: "zone",
    header: "المنطقة",
    accessorFn: (r) => r.zone ?? "—",
    cell: ({ row }) => row.original.zone ?? "—",
  },
  {
    // خانةُ علامةٍ ميدانية للعدّ اليدويّ — بلا قيمةٍ تُنسَخ فلا accessorFn لها.
    id: "fieldMark",
    header: "علامة ميدانية",
    enableSorting: false,
    meta: { align: "center", width: "status" },
    cell: () => <span className="text-xl text-muted-foreground">□</span>,
  },
];

export default function StocktakeRemaining() {
  const params = useParams();
  const sessionId = Number(params.id);
  const enabled = Number.isFinite(sessionId) && sessionId > 0;
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canOperation = (path: string) => canLifecycleOperation(me.data, path, true);
  const [q, setQ] = useState("");
  const qDeferred = useDeferredValue(q.trim());
  const [assignmentId, setAssignmentId] = useState("");
  const [page, setPage] = useState(0);

  const monitor = trpc.stocktakes.monitor.useQuery(
    { sessionId },
    { enabled: enabled && canOperation("stocktakes.monitor"), refetchInterval: 10_000 },
  );
  const monitorData = canOperation("stocktakes.monitor") ? monitor.data : undefined;
  const remaining = trpc.stocktakes.remaining.useQuery(
    {
      sessionId,
      q: qDeferred || undefined,
      assignmentId: assignmentId ? Number(assignmentId) : undefined,
      limit: PAGE,
      offset: page * PAGE,
    },
    { enabled: enabled && canOperation("stocktakes.remaining"), refetchInterval: 10_000 },
  );
  const remainingData = canOperation("stocktakes.remaining") ? remaining.data : undefined;

  useEffect(() => setPage(0), [qDeferred, assignmentId]);
  useEffect(() => {
    const totalRows = remainingData?.total;
    if (totalRows == null || totalRows === 0) return;
    const lastPage = Math.max(0, Math.ceil(totalRows / PAGE) - 1);
    if (page > lastPage) setPage(lastPage);
  }, [page, remainingData?.total]);

  if (!enabled) return <ErrorState message="معرّف جلسة الجرد غير صالح." />;
  if (me.isLoading) return <LoadingState />;
  if (!canOperation("stocktakes.remaining")) return <ErrorState message="يتطلب العرض تفويض كشف المنتجات المتبقية." />;
  if ((remaining.isLoading || (canOperation("stocktakes.monitor") && monitor.isLoading)) && !remainingData) {
    return <LoadingState message="جارٍ إعداد كشف المنتجات المتبقية…" />;
  }
  if (remaining.error) {
    return <ErrorState message={remaining.error.message} onRetry={() => void remaining.refetch()} />;
  }
  if (!remainingData) return <ErrorState message="تعذّر تحميل كشف المنتجات المتبقية." />;

  const { session, total, items } = remainingData;
  const assignments = monitorData?.assignments ?? [];
  const generatedAt = new Date();
  const progress = monitorData?.progress;

  async function fetchAll() {
    const all: typeof items = [];
    const batchSize = 2_000;
    let offset = 0;
    while (true) {
      const page = await utils.client.stocktakes.remaining.query({
        sessionId,
        q: qDeferred || undefined,
        assignmentId: assignmentId ? Number(assignmentId) : undefined,
        limit: batchSize,
        offset,
      });
      all.push(...page.items);
      offset += page.items.length;
      if (page.items.length === 0 || offset >= page.total) break;
    }
    return all;
  }

  function exportRemaining() {
    exportRows(fetchAll, {
      filename: `المنتجات-المتبقية-${session.code}`,
      title: `المنتجات المتبقية — ${session.name}`,
      meta: [
        { label: "الجلسة", value: session.code },
        { label: "الفرع", value: session.branchName },
        { label: "العامل/الفريق", value: assignmentId ? assignments.find((a) => a.id === Number(assignmentId))?.name ?? "—" : "الكل" },
        { label: "إجمالي النطاق", value: String(progress?.total ?? "—") },
        { label: "المعدود", value: String(progress?.counted ?? "—") },
        { label: "عدد المنتجات", value: String(total) },
        { label: "وقت إنشاء الكشف", value: generatedAt.toLocaleString("ar-IQ-u-nu-latn") },
      ],
      columns: [
        { key: "productName", header: "المنتج" },
        { key: "variantName", header: "المتغيّر", map: (r) => r.variantName ?? "" },
        { key: "sku", header: "رمز الصنف" },
        { key: "barcode", header: "الباركود", map: (r) => r.barcode ?? "" },
        { key: "baseUnit", header: "الوحدة", map: (r) => r.baseUnit ?? "" },
        { key: "assignmentName", header: "مجموعة التوجيه المقترحة" },
        { key: "zone", header: "المنطقة", map: (r) => r.zone ?? "" },
      ],
    });
  }

  async function printRemaining() {
    if (!reservePrintWindow()) {
      notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة وأعد المحاولة.");
      return;
    }
    try {
      const printableItems = await fetchAll();
      const opened = printReportDoc({
      title: "كشف المنتجات المتبقية في الجرد",
      notifyOnBlock: false,
      docNum: session.code,
      headerExtra: [
        { label: "الجلسة", value: session.name },
        { label: "الفرع", value: session.branchName },
        { label: "العامل/الفريق", value: assignmentId ? assignments.find((a) => a.id === Number(assignmentId))?.name ?? "—" : "الكل" },
        { label: "إجمالي النطاق", value: progress ? fmtInt(progress.total) : "—" },
        { label: "المعدود", value: progress ? fmtInt(progress.counted) : "—" },
        { label: "العدد المتبقي", value: fmtInt(total) },
        { label: "وقت الإنشاء", value: fmtBaghdadDateTime(generatedAt) },
      ],
      note: "قائمة عمل ميدانية عمياء: لا تتضمن الرصيد الدفتري أو التكلفة. ضع علامة أمام المنتج بعد جرده ثم سجّل العدّ في النظام.",
      columns: [
        { key: "check", label: "تم", align: "center" },
        { key: "product", label: "المنتج" },
        { key: "sku", label: "رمز الصنف" },
        { key: "barcode", label: "الباركود" },
        { key: "unit", label: "الوحدة" },
        { key: "worker", label: "العامل/المنطقة" },
      ],
      rows: printableItems.map((r) => ({
        check: "□",
        product: variantDisplayName(r),
        sku: r.sku,
        barcode: r.barcode ?? "—",
        unit: r.baseUnit ?? "—",
        worker: `${r.assignmentName}${r.zone ? ` — ${r.zone}` : ""}`,
      })),
      orientation: "landscape",
      });
      if (!opened) {
        releaseReservedPrintWindow();
        notify.err("حجب المتصفح نافذة الطباعة — اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
      }
    } catch (err) {
      releaseReservedPrintWindow();
      notify.err(err);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-sm">
        <Link href={`/stocktakes/${sessionId}`} className="font-semibold text-primary hover:underline">
          → متابعة الجرد
        </Link>
        <span className="text-border">/</span>
        <span className="text-muted-foreground">المنتجات المتبقية</span>
      </div>

      <PageHeader
        title="المنتجات المتبقية في الجرد"
        description={
          <>
            {session.name} · <span className="font-mono" dir="ltr">{session.code}</span> · {session.branchName}
          </>
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void Promise.all([remaining.refetch(), monitor.refetch()])}>
              <RefreshCw aria-hidden className={`size-4 ${remaining.isFetching ? "animate-spin" : ""}`} /> تحديث
            </Button>
            <Button variant="outline" size="sm" disabled={total === 0} onClick={() => void printRemaining()}>
              <Printer aria-hidden className="size-4" /> طباعة كشف العمل
            </Button>
            <Button size="sm" disabled={total === 0} onClick={exportRemaining}>
              <Download aria-hidden className="size-4" /> تصدير Excel
            </Button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">المتبقي وفق الفلتر:</span>
          <span className="font-extrabold text-primary tabular-nums" dir="ltr">{fmtInt(total)}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <span className="font-semibold text-foreground">كشف توجيه جاهز للعمال:</span>
          <span>ابحث بالاسم أو رمز الصنف أو الباركود، أو اختر العامل/المنطقة، ثم اطبع الكشف أو صدّره (لا يظهر فيه أي رصيد دفتري).</span>
        </div>
      </div>

      <Card className="gap-0 py-0">
        <div className="flex flex-wrap items-center gap-3 border-b p-3">
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={q}
            onChange={setQ}
            placeholder="بحث: اسم المنتج / رمز الصنف / العامل / المنطقة…"
            className="min-w-64 flex-1 sm:max-w-md"
            inputClassName="h-9 text-sm"
          />
          <FilterField label="العامل / المنطقة" className="min-w-52">
            <AppSelect
              aria-label="العامل / المنطقة"
              value={assignmentId}
              onValueChange={setAssignmentId}
            >
              <option value="">كل العمال والمناطق</option>
              {assignments.map((a) => (
                <option key={a.id} value={a.id}>{a.name}{a.zone ? ` — ${a.zone}` : ""}</option>
              ))}
            </AppSelect>
          </FilterField>
          <span className="me-auto text-xs text-muted-foreground">
            {remaining.isFetching ? "يُحدَّث…" : `${fmtInt(total)} منتج متبقٍ`}
          </span>
        </div>

        <DataTable<RemainingRow>
          columns={remainingColumns}
          data={items}
          /* البحث والفلتر في شريط البطاقة أعلاه (يغذّيان الاستعلام) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
          searchable={false}
          externalFiltersActive={qDeferred !== "" || assignmentId !== ""}
          loading={remaining.isLoading}
          /* الخطأ يُعالَج بعودةٍ مبكّرة أعلاه (ErrorState لكامل الشاشة) ⇒ لا حاجة لـerrorState هنا. */
          /* الترقيم خادميّ (limit/offset) ⇒ شريطٌ واحد داخل الجدول بدل شريطٍ يدويّ تحته. */
          serverPagination={{ page, onPageChange: setPage, pageSize: PAGE, total }}
          emptyText="لا توجد منتجات متبقية ضمن هذا الفلتر."
        />
      </Card>
    </div>
  );
}
