import { DataTable } from "@/components/data-table/DataTable";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { AppSelect } from "@/components/ui/AppSelect";
import { FilterField } from "@/components/list";
import { DEFAULT_PERIOD } from "@/components/reports/PeriodFilter";
import { StatementPeriodDetailBar, type StatementDetailLevel } from "@/components/statements/PartyCommandBar";
import type { StatementLineItem } from "@/lib/statementPeriodLedger";
import { fmtQty } from "@shared/quantityFormat";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { exportRows } from "@/lib/export";
import { notify } from "@/lib/notify";
import { fmtBaghdadDate, fmtDate } from "@/lib/date";
import { sourceTypeLabel } from "@/lib/labels";
import { INVOICE_FILTER_METHODS, METHOD_LABEL, paymentMethodLabel, type InvoiceFilterMethod } from "@/lib/paymentMethod";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { printSalesReportV2 } from "@/lib/printing/printTemplatesV2";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { D, fmtAr, formatQuantity } from "@/lib/money";
import { canViewOperationData } from "@shared/operationPermissions";
import { INVOICE_STATUSES, invoiceStatusLabel, isDeadInvoiceStatus, type InvoiceStatus } from "@shared/invoiceStatus";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import type { ColumnDef } from "@tanstack/react-table";
import { Printer, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { ACTION_LABELS } from "@shared/actionLabels";

type ReportRow = RouterOutputs["reports"]["salesReport"]["rows"][number];
type TopRow = RouterOutputs["reports"]["topProducts"][number];
type SlowRow = RouterOutputs["reports"]["slowMovers"][number];
type CatRow = RouterOutputs["reports"]["profitByCategory"][number];

// التعريب من `@shared/invoiceStatus` (مصدر الحقيقة الوحيد) — كان قاموساً محلّياً يُسقِط
// `SUPERSEDED` فتُعرَض/تُصدَّر/تُطبَع رمزاً إنجليزياً خاماً عبر `?? s`.
// خريطة الأصناف اللونية تبقى محلّية: نطاقها العرض لا التعريب.
const STATUS_CLS: Record<string, string> = {
  PAID: "badge-status-active",
  PARTIALLY_PAID: "badge-stock-low",
  PENDING: "bg-muted text-muted-foreground",
  RETURNED: "badge-stock-out",
  CANCELLED: "badge-stock-out",
};
// المصادر/طرق الدفع من القواميس المركزية (@/lib/labels + @/lib/paymentMethod) —
// WORKORDER = «أمر شغل» (كان «طلب خدمة» محلياً هنا فخالف بقية الشاشات).
// فاتورة بلا طريقة دفع مسجَّلة تُعرض «آجل» (لا «—») — سياق تقرير مبيعات.
const payMethodOf = (m: string | null | undefined) => (m ? paymentMethodLabel(m) : "آجل");

const fmt = fmtAr;
const invoiceRemaining = (r: Pick<ReportRow, "total" | "paidAmount" | "returnedTotal">) => {
  const value = D(r.total).minus(D(r.paidAmount)).minus(D(r.returnedTotal ?? "0"));
  return value.isNegative() ? D(0) : value;
};
const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const invoiceColumns: ColumnDef<ReportRow, unknown>[] = [
  {
    accessorKey: "invoiceNumber",
    header: "رقم الفاتورة",
    cell: (c) => (
      <Link href={`/invoices/${c.row.original.id}`}>
        <span className="font-mono text-xs text-primary underline-offset-2 hover:underline" dir="ltr">
          {c.getValue() as string}
        </span>
      </Link>
    ),
  },
  {
    accessorKey: "invoiceDate",
    header: "التاريخ",
    cell: (c) => (
      <div className="leading-tight">
        <div>{fmtDate(c.getValue() as string)}</div>
        <div className="mt-0.5 text-2xs text-muted-foreground" dir="ltr">
          {new Date(c.getValue() as string).toLocaleTimeString("ar-IQ-u-nu-latn", { hour: "2-digit", minute: "2-digit" })}
        </div>
      </div>
    ),
  },
  {
    accessorKey: "customerName",
    header: "العميل",
    cell: (c) => (c.getValue() as string) ?? "—",
  },
  {
    accessorKey: "sourceType",
    header: "المصدر",
    cell: (c) => sourceTypeLabel(c.getValue() as string),
  },
  { accessorKey: "branchName", header: "الفرع", cell: (c) => (c.getValue() as string) ?? "—" },
  { accessorKey: "salespersonName", header: "الكاشير / البائع", cell: (c) => (c.getValue() as string) ?? "—" },
  { accessorKey: "shiftId", header: "الوردية", cell: (c) => (c.getValue() as number | null) ?? "—" },
  { accessorKey: "posDeviceId", header: "محطة البيع", cell: (c) => (c.getValue() as string) ?? "—" },
  {
    accessorKey: "paymentMethod",
    header: "طريقة الدفع",
    cell: (c) => {
      const m = c.getValue() as string | null;
      return (
        <span className="inline-flex items-center gap-1.5">
          {m === "CARD" && <CardBrandLogos size="xs" />}
          <span>{payMethodOf(m)}</span>
        </span>
      );
    },
  },
  {
    accessorKey: "subtotal",
    header: "قبل الخصم",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "discountAmount",
    header: "الخصم",
    cell: (c) => <span className="tabular-nums text-muted-foreground" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "taxAmount",
    header: "الضريبة",
    cell: (c) => <span className="tabular-nums text-muted-foreground" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "total",
    header: "الإجمالي",
    cell: (c) => (
      <span className="tabular-nums" dir="ltr">
        {fmt(c.getValue() as string)}
      </span>
    ),
  },
  {
    accessorKey: "returnedTotal",
    header: "المرتجع",
    cell: (c) => {
      const value = c.getValue() as string;
      return <span className={`tabular-nums ${D(value).gt(0) ? "text-money-negative font-medium" : "text-muted-foreground"}`} dir="ltr">{fmt(value)}</span>;
    },
  },
  {
    accessorKey: "paidAmount",
    header: "المدفوع",
    cell: (c) => (
      <span className="tabular-nums" dir="ltr">
        {fmt(c.getValue() as string)}
      </span>
    ),
  },
  {
    id: "unpaid",
    header: "المتبقّي",
    cell: (c) => {
      // المتبقي الصافي بعد المدفوع والمرتجع، بدقة Decimal.
      const unpaidD = invoiceRemaining(c.row.original);
      const isOwing = unpaidD.gt(0);
      return (
        <span className={`tabular-nums ${isOwing ? "text-money-negative font-medium" : ""}`} dir="ltr">
          {fmt(unpaidD.toString())}
        </span>
      );
    },
  },
  {
    accessorKey: "status",
    header: "الحالة",
    cell: (c) => {
      const s = c.getValue() as string;
      return (
        <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[s] ?? "bg-muted text-muted-foreground"}`}>
          {invoiceStatusLabel(s)}
        </span>
      );
    },
  },
  {
    accessorKey: "costTotal",
    header: "التكلفة الأصلية (تاريخية)",
    cell: (c) => <span className="tabular-nums text-muted-foreground" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "netRevenue",
    header: "صافي الإيراد",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "netCOGS",
    header: "صافي تكلفة المبيعات",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "profit",
    header: "الربح",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
];

const INVOICE_COST_COLUMNS = new Set(["costTotal", "netCOGS", "profit"]);

/** حالات الفاتورة المتاحة في فلتر التقرير — مرآة enum الخادم عبر المصدر المشترك.
 *  `SUPERSEDED` كانت مفقودةً هنا ⇒ لا سبيل لحصر الفواتير المُصحَّحة من التقرير. */
const STATUS_OPTIONS = INVOICE_STATUSES;
/** مصادر الفاتورة — تشمل ONLINE (كانت مفقودة من الفلتر رغم دعم الخادم لها). */
const SOURCE_OPTIONS = ["POS", "ONLINE", "ORDER", "WORKORDER"] as const;

type Tab = "invoices" | "top" | "slow" | "category";

export default function SalesReport() {
  const [tab, setTab] = useState<Tab>("invoices");
  // فلاتر محفوظة في querystring (useUrlFilters) — تعيش مع فتح التفاصيل والرجوع وتُشارَك رابطاً.
  // يلتقط يوم المحاسبة UTC عند فتح التقرير؛ فلاتر الرابط الصريحة تبقى مقدّمة عليه.
  const [initialPeriod] = useState(DEFAULT_PERIOD);
  const [f, setF, resetF] = useUrlFilters({
    from: initialPeriod.from,
    to: initialPeriod.to,
    preset: initialPeriod.preset as string,
    detail: "normal",
    branch: "",
    source: "",
    status: "",
    method: "",
    seller: "",
  });
  const detailLevel = (f.detail === "detailed" ? "detailed" : "normal") as StatementDetailLevel;
  const [topBy, setTopBy] = useState<"revenue" | "qty">("revenue");
  const [sinceDays, setSinceDays] = useState(90);

  const me = trpc.auth.me.useQuery();
  const showCost = !!me.data && canViewOperationData(me.data, "purchaseCost") && canViewOperationData(me.data, "profitMargin");
  const branches = trpc.branches.list.useQuery();
  // موظفو المبيعات الذين لديهم فواتير (نفس مصدر فلتر شاشة الفواتير) — بلا كشف دليل المستخدمين.
  const salespeople = trpc.sales.salespeople.useQuery(undefined, { retry: false });
  // فلتر الفواتير — مُستخرَج ليُعاد استعماله في التصدير الكامل (جمع كل الصفحات عبر cursor).
  const invoiceFilters = {
    from: f.from || undefined,
    to: f.to || undefined,
    branchId: f.branch ? Number(f.branch) : undefined,
    sourceTypes: f.source ? [f.source as (typeof SOURCE_OPTIONS)[number]] : undefined,
    statuses: f.status ? [f.status as (typeof STATUS_OPTIONS)[number]] : undefined,
    paymentMethods: f.method ? [f.method as InvoiceFilterMethod | "NONE"] : undefined,
    salespersonId: f.seller ? Number(f.seller) : undefined,
    includeItems: detailLevel === "detailed",
  };
  const invoiceQ = trpc.reports.salesReport.useQuery(invoiceFilters, { enabled: tab === "invoices" });
  const topQ = trpc.reports.topProducts.useQuery(
    {
      from: f.from || undefined,
      to: f.to || undefined,
      branchId: f.branch ? Number(f.branch) : undefined,
      limit: 20,
      by: topBy,
    },
    { enabled: tab === "top" }
  );
  const slowQ = trpc.reports.slowMovers.useQuery(
    {
      sinceDays,
      branchId: f.branch ? Number(f.branch) : undefined,
      limit: 50,
    },
    { enabled: tab === "slow" }
  );
  const catQ = trpc.reports.profitByCategory.useQuery(
    {
      from: f.from || undefined,
      to: f.to || undefined,
      branchId: f.branch ? Number(f.branch) : undefined,
    },
    { enabled: tab === "category" }
  );

  // عدّاد الفلاتر النشطة (عدا الفترة) — يُظهر زرّ المسح عند الحاجة فقط.
  const activeCount = [f.branch, f.source, f.status, f.method, f.seller].filter(Boolean).length;

  const invRows = invoiceQ.data?.rows ?? [];
  const totals = invoiceQ.data?.totals;

  return (
    <div className="space-y-4">
      <PageHeader
        title="تقارير المبيعات"
        description="تقرير الفواتير والأصناف الأكثر والأبطأ مبيعاً والربح حسب الفئة مع التصدير."
      />

      {/* تبويبات */}
      <div
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="tablist"
        aria-label="أقسام تقارير المبيعات"
        onKeyDown={(e) => {
          const ids = ["invoices", "top", "slow", "category"] as const;
          const idx = ids.indexOf(tab);
          const nextIdx =
            e.key === "ArrowLeft"
              ? (idx + 1) % ids.length
              : e.key === "ArrowRight"
                ? (idx - 1 + ids.length) % ids.length
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? ids.length - 1
                    : -1;
          if (nextIdx >= 0) {
            e.preventDefault();
            setTab(ids[nextIdx]);
            const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            btns[nextIdx]?.focus();
          }
        }}
      >
        {([
          ["invoices", "الفواتير"],
          ["top", "أكثر مبيعاً"],
          ["slow", "بطيئات الحركة"],
          ["category", "ربح حسب الفئة"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            tabIndex={tab === id ? 0 : -1}
            aria-selected={tab === id}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={`inline-flex min-h-8 shrink-0 items-center rounded-lg border px-3.5 py-1 text-sm whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] ${
              tab === id
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent font-medium text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* فلاتر مشتركة */}
      <Card>
        <CardContent className="p-2.5 space-y-2">
          {tab !== "slow" && (
            <StatementPeriodDetailBar
              from={f.from}
              to={f.to}
              onRangeChange={({ from, to }) => setF({ from, to, preset: "custom" })}
              detailLevel={detailLevel}
              onDetailLevelChange={(v) => setF({ detail: v })}
            />
          )}
          <div className="flex flex-wrap gap-3 items-end">
            <FilterField label="الفرع" className="w-40">
              <AppSelect aria-label="الفرع" value={f.branch} onValueChange={(v) => setF({ branch: v })}>
                <option value="">الكل</option>
                {branches.data?.map((b) => (
                  <option key={b.id} value={String(b.id)}>{b.name}</option>
                ))}
              </AppSelect>
            </FilterField>
            {tab === "invoices" && (
              <>
                <FilterField label="نوع الفاتورة" className="w-36">
                  <AppSelect aria-label="نوع الفاتورة" value={f.source} onValueChange={(v) => setF({ source: v })}>
                    <option value="">الكل</option>
                    {SOURCE_OPTIONS.map((s) => (
                      <option key={s} value={s}>{sourceTypeLabel(s)}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="الحالة" className="w-36">
                  <AppSelect aria-label="الحالة" value={f.status} onValueChange={(v) => setF({ status: v })}>
                    <option value="">الكل</option>
                    {STATUS_OPTIONS.map((s) => (
                      <option key={s} value={s}>{invoiceStatusLabel(s)}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="طريقة الدفع" className="w-40">
                  <AppSelect aria-label="طريقة الدفع" value={f.method} onValueChange={(v) => setF({ method: v })}>
                    <option value="">الكل</option>
                    {/* طرق الفاتورة وحدها — EXCHANGE طريقةُ سندِ صيرفةٍ لا تُكتب على فاتورة ويرفضها عقد التقرير. */}
                    {INVOICE_FILTER_METHODS.map((m) => (
                      <option key={m} value={m}>{METHOD_LABEL[m]}</option>
                    ))}
                    <option value="NONE">آجل (بلا طريقة مسجَّلة)</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="الكاشير / البائع" className="w-44">
                  <AppSelect aria-label="الكاشير / البائع" value={f.seller} onValueChange={(v) => setF({ seller: v })}>
                    <option value="">— كل الموظفين —</option>
                    {(salespeople.data ?? []).map((u) =>
                      u.id != null ? (
                        <option key={u.id} value={String(u.id)}>{u.name}</option>
                      ) : null,
                    )}
                  </AppSelect>
                </FilterField>
              </>
            )}
            {tab === "top" && (
              <FilterField label="الترتيب" className="w-32">
                <AppSelect aria-label="الترتيب" value={topBy} onValueChange={(v) => setTopBy(v as "revenue" | "qty")}>
                  <option value="revenue">بالإيراد</option>
                  <option value="qty">بالكمية</option>
                </AppSelect>
              </FilterField>
            )}
            {tab === "slow" && (
              <div className="flex flex-col gap-1">
                <label htmlFor="sales-report-since-days" className="text-xs text-muted-foreground">منذ (يوم)</label>
                <input
                  id="sales-report-since-days"
                  type="number"
                  min={7}
                  max={365}
                  value={sinceDays}
                  onChange={(e) => setSinceDays(Math.max(1, Math.min(365, Number(e.target.value) || 90)))}
                  className={`${selectCls} w-24 tabular-nums`}
                  dir="ltr"
                />
              </div>
            )}
            {activeCount > 0 && (
              <Button variant="ghost" size="sm" onClick={resetF} className="text-muted-foreground">
                <X aria-hidden className="size-4" />
                {FILTER_LABELS.reset}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {tab === "invoices" && (
        <InvoicesTab
          rows={invRows}
          totals={totals}
          isLoading={invoiceQ.isLoading}
          error={invoiceQ.error}
          onRetry={() => void invoiceQ.refetch()}
          from={f.from}
          to={f.to}
          branchLabel={f.branch === "" ? "الكل" : branches.data?.find((b) => b.id === Number(f.branch))?.name ?? "—"}
          filters={invoiceFilters}
          truncated={invoiceQ.data?.nextCursor != null}
          showCost={showCost}
          detailLevel={detailLevel}
        />
      )}
      {tab === "top" && (
        <TopProductsTab
          rows={topQ.data ?? []}
          isLoading={topQ.isLoading}
          error={topQ.error}
          onRetry={() => void topQ.refetch()}
          by={topBy}
          from={f.from}
          to={f.to}
          showCost={showCost}
        />
      )}
      {tab === "slow" && (
        <SlowMoversTab
          rows={slowQ.data ?? []}
          isLoading={slowQ.isLoading}
          error={slowQ.error}
          onRetry={() => void slowQ.refetch()}
          sinceDays={sinceDays}
        />
      )}
      {tab === "category" && (
        <CategoryProfitTab
          rows={catQ.data ?? []}
          isLoading={catQ.isLoading}
          error={catQ.error}
          onRetry={() => void catQ.refetch()}
          from={f.from}
          to={f.to}
          showCost={showCost}
        />
      )}
    </div>
  );
}

/* ============================ تبويبة الفواتير ============================ */

function InvoicesTab({
  rows,
  totals,
  isLoading,
  error,
  onRetry,
  from,
  to,
  branchLabel,
  filters,
  truncated,
  showCost,
  detailLevel,
}: {
  rows: ReportRow[];
  totals: RouterOutputs["reports"]["salesReport"]["totals"] | undefined;
  isLoading: boolean;
  error?: unknown;
  onRetry?: () => void;
  from: string;
  to: string;
  branchLabel: string;
  filters: {
    from?: string;
    to?: string;
    branchId?: number;
    sourceTypes?: ("POS" | "ONLINE" | "ORDER" | "WORKORDER")[];
    statuses?: InvoiceStatus[];
    paymentMethods?: (InvoiceFilterMethod | "NONE")[];
    salespersonId?: number;
    includeItems?: boolean;
  };
  truncated: boolean;
  showCost: boolean;
  detailLevel: StatementDetailLevel;
}) {
  const utils = trpc.useUtils();
  const [exporting, setExporting] = useState(false);
  const visibleInvoiceColumns = useMemo(() => {
    const base = showCost
      ? invoiceColumns
      : invoiceColumns.filter((c) => !INVOICE_COST_COLUMNS.has(c.id ?? ("accessorKey" in c ? String(c.accessorKey) : "")));
    if (detailLevel !== "detailed") return base;
    const itemsCol: ColumnDef<ReportRow, unknown> = {
      id: "itemsDetail",
      header: "تفاصيل البنود",
      meta: { width: "wide", wrap: true },
      cell: (c) => {
        const items = (c.row.original as ReportRow & { items?: StatementLineItem[] }).items;
        if (!items?.length) return <span className="text-xs text-muted-foreground">—</span>;
        return (
          <div className="space-y-0.5 text-2xs">
            {items.map((it, idx) => (
              <div key={idx} className="flex items-center justify-between gap-2">
                <span>{it.productName}{it.unitName ? ` (${it.unitName})` : ""}</span>
                <span className="tabular-nums text-muted-foreground" dir="ltr">
                  {fmtQty(it.quantity)} × {fmt(it.unitPrice)} = {fmt(it.total)}
                </span>
              </div>
            ))}
          </div>
        );
      },
    };
    const next = [...base];
    next.splice(Math.min(3, next.length), 0, itemsCol);
    return next;
  }, [showCost, detailLevel]);

  // التصدير/الطباعة الكاملان: حين تتجاوز النتائج حدّ الصفحة (truncated) نجمع كل الصفحات عبر cursor
  // بدل تصدير أوّل ١٠٠٠ صفٍّ صامتاً (تدقيق ١٧/٧). سقف ٢٠٠ صفحة × ٥٠٠٠ = مليون صفّ حارس ضدّ حلقة لا تنتهي.
  async function fetchAllRows(): Promise<ReportRow[]> {
    if (!truncated) return rows;
    const acc: ReportRow[] = [];
    let cursor: number | undefined = undefined;
    for (let page = 0; page < 200; page++) {
      const res: RouterOutputs["reports"]["salesReport"] = await utils.reports.salesReport.fetch({
        ...filters,
        limit: 5000,
        cursor,
      });
      acc.push(...res.rows);
      if (res.nextCursor == null) break;
      cursor = res.nextCursor;
    }
    return acc;
  }

  return (
    <>
      {truncated && (
        <div role="status" className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]">
          النتائج تتجاوز حدّ العرض — البطاقات أعلاه تشمل <strong>كامل النطاق</strong>، أمّا الجدول والطباعة فيعرضان أحدث ١٠٠٠ فاتورة فقط.
          زرّ «تصدير Excel» يجمع <strong>كلّ</strong> الفواتير المطابقة، أو ضيّق النطاق الزمني لعرضٍ كامل على الشاشة.
        </div>
      )}
      {totals && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">عدد الفواتير:</span>
            <span className="font-extrabold tabular-nums">{totals.count}</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">الإجمالي:</span>
            <span className="font-extrabold tabular-nums" dir="ltr">{fmt(totals.total)}</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">المحصَّل:</span>
            <span className="font-extrabold tabular-nums text-money-positive" dir="ltr">{fmt(totals.paid)}</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">المتبقّي:</span>
            <span className={`font-extrabold tabular-nums ${D(totals.unpaid).gt(0) ? "text-money-negative" : "text-foreground"}`} dir="ltr">
              {fmt(totals.unpaid)}
            </span>
          </div>
        </div>
      )}
      <DataTable
        columns={visibleInvoiceColumns}
        data={rows}
        searchPlaceholder="بحث في التقرير…"
        loading={isLoading}
        error={error}
        onRetry={onRetry}
        emptyText="لا فواتير في هذا النطاق."
        toolbar={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={!rows.length}
              onClick={async () => {
                if (!reservePrintWindow()) {
                  notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
                  return;
                }
                try {
                  const allRows = await fetchAllRows();
                  const ok = printSalesReportV2({
                    periodLabel: `${from || "البداية"} — ${to || "الآن"}`,
                    branchLabel,
                    invoiceCount: totals?.count ?? allRows.length,
                    totalSum: totals?.total ?? "0",
                    paidSum: totals?.paid ?? "0",
                    unpaidSum: totals?.unpaid ?? "0",
                    rows: allRows.map((r) => ({
                      invoiceNumber: r.invoiceNumber,
                      date: fmtBaghdadDate(r.invoiceDate),
                      customerName: r.customerName ?? "—",
                      branchName: r.branchName ?? "—",
                      salespersonName: r.salespersonName ?? "—",
                      shiftId: r.shiftId,
                      paymentMethod: payMethodOf(r.paymentMethod),
                      subtotal: r.subtotal,
                      discount: r.discountAmount,
                      tax: r.taxAmount,
                      total: r.total,
                      paid: r.paidAmount,
                      returned: r.returnedTotal,
                      remaining: invoiceRemaining(r).toString(),
                      cost: showCost ? r.costTotal ?? undefined : undefined,
                      netRevenue: r.netRevenue,
                      netCOGS: showCost ? r.netCOGS ?? undefined : undefined,
                      profit: showCost ? r.profit ?? undefined : undefined,
                      status: invoiceStatusLabel(r.status),
                      statusColor: isDeadInvoiceStatus(r.status)
                        ? "#8A1F11"
                        : r.status === "PAID"
                          ? "#0D6B52"
                          : r.status === "PARTIALLY_PAID"
                            ? "#92400E"
                            : "#4E5148",
                      items: detailLevel === "detailed" ? (r as ReportRow & { items?: StatementLineItem[] }).items : undefined,
                    })),
                  });
                  if (!ok) {
                    releaseReservedPrintWindow();
                    notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
                  }
                } catch (e) {
                  releaseReservedPrintWindow();
                  notify.err(e);
                }
              }}
            >
              طباعة / PDF
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!rows.length || exporting}
              onClick={async () => {
                // تصدير كامل: يجمع كل الصفحات حين truncated (لا أوّل ١٠٠٠ فقط) — الملف يطابق البطاقات.
                setExporting(true);
                try {
                  const allRows = await fetchAllRows();
                  exportRows(allRows, {
                    filename: `تقرير-المبيعات-${from || "البداية"}-${to || "الآن"}`,
                    columns: [
                      { key: "invoiceNumber", header: "رقم الفاتورة" },
                      {
                        key: "invoiceDate",
                        header: "التاريخ",
                        map: (r) => fmtDate(r.invoiceDate),
                      },
                      { key: "customerName", header: "العميل" },
                      { key: "sourceType", header: "النوع", map: (r) => sourceTypeLabel(r.sourceType) },
                      { key: "branchName", header: "الفرع", map: (r) => r.branchName ?? "" },
                      { key: "salespersonName", header: "الكاشير / البائع", map: (r) => r.salespersonName ?? "" },
                      { key: "shiftId", header: "رقم الوردية", map: (r) => r.shiftId ?? "" },
                      { key: "posDeviceId", header: "محطة البيع", map: (r) => r.posDeviceId ?? "" },
                      { key: "paymentMethod", header: "طريقة الدفع", map: (r) => payMethodOf(r.paymentMethod) },
                      { key: "subtotal", header: "قبل الخصم", map: (r) => D(r.subtotal).toNumber() },
                      { key: "discountAmount", header: "الخصم", map: (r) => D(r.discountAmount).toNumber() },
                      { key: "taxAmount", header: "الضريبة", map: (r) => D(r.taxAmount).toNumber() },
                      { key: "total", header: "الإجمالي", map: (r) => D(r.total).toNumber() },
                      { key: "paidAmount", header: "المدفوع", map: (r) => D(r.paidAmount).toNumber() },
                      { key: "returnedTotal", header: "المرتجع", map: (r) => D(r.returnedTotal).toNumber() },
                      { key: "remaining" as const, header: "المتبقي", map: (r: ReportRow) => invoiceRemaining(r).toNumber() },
                      { key: "netRevenue", header: "صافي الإيراد", money: true, moneyPrecision: 2, map: (r: ReportRow) => D(r.netRevenue).toNumber() },
                      ...(showCost ? [{
                        key: "costTotal" as const,
                        header: "التكلفة الأصلية (تاريخية)",
                        money: true,
                        moneyPrecision: 2 as const,
                        map: (r: ReportRow) => r.costTotal == null ? null : D(r.costTotal).toNumber(),
                      }, {
                        key: "netCOGS" as const,
                        header: "صافي تكلفة المبيعات",
                        money: true,
                        moneyPrecision: 2 as const,
                        map: (r: ReportRow) => r.netCOGS == null ? null : D(r.netCOGS).toNumber(),
                      }, {
                        key: "profit" as const,
                        header: "الربح",
                        money: true,
                        moneyPrecision: 2 as const,
                        map: (r: ReportRow) => r.profit == null ? null : D(r.profit).toNumber(),
                      }] : []),
                      ...(detailLevel === "detailed" ? [{
                        key: "items" as const,
                        header: "بنود الفاتورة",
                        map: (r: ReportRow) => {
                          const items = (r as ReportRow & { items?: StatementLineItem[] }).items;
                          return items?.length
                            ? items.map((it) => `${it.productName} × ${fmtQty(it.quantity)} = ${fmt(it.total)}`).join(" | ")
                            : "";
                        },
                      }] : []),
                      { key: "status", header: "الحالة", map: (r) => invoiceStatusLabel(r.status) },
                    ],
                  });
                } catch (err) {
                  notify.err(err, "تعذّر تصدير تقرير المبيعات — تحقّق من الاتصال وأعد المحاولة.");
                } finally {
                  setExporting(false);
                }
              }}
            >
              {exporting ? ACTION_LABELS.exporting : "تصدير Excel"}
            </Button>
          </>
        }
      />
    </>
  );
}

/* ============================ أكثر المنتجات مبيعاً ============================ */

const topColumns: ColumnDef<TopRow, unknown>[] = [
  { accessorKey: "productName", header: "المنتج" },
  { accessorKey: "categoryName", header: "الفئة", cell: (c) => (c.getValue() as string) ?? "—" },
  {
    accessorKey: "qtySold",
    header: "الكمية المباعة",
    cell: (c) => <span className="tabular-nums" dir="ltr">{formatQuantity(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "revenue",
    header: "الإيراد",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "cost",
    header: "التكلفة",
    cell: (c) => <span className="tabular-nums text-muted-foreground" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "profit",
    header: "الربح",
    cell: (c) => {
      const v = c.getValue() as string;
      const cls = D(v).gte(0) ? "text-money-positive" : "text-money-negative";
      return <span className={`tabular-nums font-medium ${cls}`} dir="ltr">{fmt(v)}</span>;
    },
  },
  {
    accessorKey: "marginPct",
    header: "هامش %",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}%</span>,
  },
  {
    accessorKey: "invoicesCount",
    header: "عدد الفواتير",
    cell: (c) => <span className="tabular-nums" dir="ltr">{c.getValue() as number}</span>,
  },
];

const COST_KEYS_TOP = new Set(["cost", "profit", "marginPct"]);

function TopProductsTab({
  rows,
  isLoading,
  error,
  onRetry,
  by,
  from,
  to,
  showCost,
}: {
  rows: TopRow[];
  isLoading: boolean;
  error?: unknown;
  onRetry?: () => void;
  by: "revenue" | "qty";
  from: string;
  to: string;
  showCost: boolean;
}) {
  const cols = useMemo(
    () => showCost ? topColumns : topColumns.filter((c) => !COST_KEYS_TOP.has((c as { accessorKey?: string }).accessorKey ?? "")),
    [showCost],
  );
  return (
    <DataTable
      columns={cols}
      data={rows}
      searchPlaceholder="بحث في المنتجات…"
      loading={isLoading}
      error={error}
      onRetry={onRetry}
      emptyText="لا مبيعات في هذا النطاق."
      toolbar={
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              printReportDoc({
                title: `الأكثر مبيعاً (${by === "qty" ? "بالكمية" : "بالإيراد"})`,
                orientation: "landscape",
                headerExtra: [{ label: "الفترة", value: `${from} — ${to}` }],
                columns: [
                  { key: "productName", label: "المنتج" },
                  { key: "categoryName", label: "الفئة" },
                  { key: "qtySold", label: "الكمية المباعة", align: "left" },
                  { key: "revenue", label: "الإيراد", align: "left" },
                  ...(showCost ? [
                    { key: "cost", label: "التكلفة", align: "left" as const },
                    { key: "profit", label: "الربح", align: "left" as const },
                    { key: "marginPct", label: "هامش %", align: "left" as const },
                  ] : []),
                  { key: "invoicesCount", label: "عدد الفواتير", align: "center" },
                ],
                rows: rows.map((r) => ({
                  productName: r.productName,
                  categoryName: r.categoryName ?? "—",
                  qtySold: formatQuantity(r.qtySold),
                  revenue: fmt(r.revenue),
                  ...(showCost ? {
                    cost: fmt(r.cost),
                    profit: fmt(r.profit),
                    marginPct: `${fmt(r.marginPct)}%`,
                  } : {}),
                  invoicesCount: String(r.invoicesCount),
                })),
              })
            }
          >
            <Printer aria-hidden className="size-4" /> طباعة A4
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              exportRows(rows, {
                filename: `أكثر-مبيعاً-${by === "qty" ? "بالكمية" : "بالإيراد"}-${from}-${to}`,
                columns: [
                  { key: "productName", header: "المنتج" },
                  { key: "categoryName", header: "الفئة", map: (r) => r.categoryName ?? "" },
                  { key: "qtySold", header: "الكمية المباعة", map: (r) => D(r.qtySold).toNumber() },
                  { key: "revenue", header: "الإيراد", map: (r) => D(r.revenue).toNumber() },
                  ...(showCost ? [
                    { key: "cost" as const, header: "التكلفة", map: (r: TopRow) => D(r.cost).toNumber() },
                    { key: "profit" as const, header: "الربح", map: (r: TopRow) => D(r.profit).toNumber() },
                    { key: "marginPct" as const, header: "هامش %", map: (r: TopRow) => D(r.marginPct).toNumber() },
                  ] : []),
                  { key: "invoicesCount", header: "عدد الفواتير" },
                ],
              })
            }
          >
            تصدير Excel
          </Button>
        </div>
      }
    />
  );
}

/* ============================ بطيئات الحركة ============================ */

const slowColumns: ColumnDef<SlowRow, unknown>[] = [
  { accessorKey: "productName", header: "المنتج" },
  { accessorKey: "categoryName", header: "الفئة", cell: (c) => (c.getValue() as string) ?? "—" },
  {
    accessorKey: "qtyInStock",
    header: "المخزون الحالي",
    cell: (c) => <span className="tabular-nums" dir="ltr">{formatQuantity(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "lastSaleDate",
    header: "آخر بيع",
    cell: (c) => {
      const v = c.getValue() as string | null;
      return v ? fmtDate(v) : <span className="text-destructive font-medium">لم يُبَع قط</span>;
    },
  },
  {
    accessorKey: "daysSinceLastSale",
    header: "أيام منذ آخر بيع",
    cell: (c) => {
      const v = c.getValue() as number | null;
      if (v == null) return <span className="text-muted-foreground">—</span>;
      const cls = v > 180 ? "text-destructive font-medium" : v > 90 ? "text-[var(--stock-low)]" : "";
      return <span className={`tabular-nums ${cls}`} dir="ltr">{v}</span>;
    },
  },
];

function SlowMoversTab({
  rows,
  isLoading,
  error,
  onRetry,
  sinceDays,
}: {
  rows: SlowRow[];
  isLoading: boolean;
  error?: unknown;
  onRetry?: () => void;
  sinceDays: number;
}) {
  return (
    <DataTable
      columns={slowColumns}
      data={rows}
      searchPlaceholder="بحث…"
      loading={isLoading}
      error={error}
      onRetry={onRetry}
      emptyText="لا منتجات بطيئة الحركة في هذا النطاق."
      toolbar={
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              printReportDoc({
                title: `الأصناف بطيئة الحركة (منذ ${sinceDays} يوم)`,
                orientation: "landscape",
                columns: [
                  { key: "productName", label: "المنتج" },
                  { key: "categoryName", label: "الفئة" },
                  { key: "qtyInStock", label: "المخزون الحالي", align: "left" },
                  { key: "lastSaleDate", label: "آخر بيع", align: "center" },
                  { key: "daysSinceLastSale", label: "أيام منذ آخر بيع", align: "center" },
                ],
                rows: rows.map((r) => ({
                  productName: r.productName,
                  categoryName: r.categoryName ?? "—",
                  qtyInStock: formatQuantity(r.qtyInStock),
                  lastSaleDate: r.lastSaleDate ? fmtDate(r.lastSaleDate) : "لم يُبَع قط",
                  daysSinceLastSale: r.daysSinceLastSale == null ? "—" : String(r.daysSinceLastSale),
                })),
              })
            }
          >
            <Printer aria-hidden className="size-4" /> طباعة A4
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              exportRows(rows, {
                filename: `بطيئات-الحركة-${sinceDays}يوم`,
                columns: [
                  { key: "productName", header: "المنتج" },
                  { key: "categoryName", header: "الفئة", map: (r) => r.categoryName ?? "" },
                  { key: "qtyInStock", header: "المخزون الحالي", map: (r) => D(r.qtyInStock).toNumber() },
                  {
                    key: "lastSaleDate",
                    header: "آخر بيع",
                    map: (r) => (r.lastSaleDate ? fmtDate(r.lastSaleDate) : "لم يُبَع قط"),
                  },
                  { key: "daysSinceLastSale", header: "أيام منذ آخر بيع", map: (r) => r.daysSinceLastSale ?? "" },
                ],
              })
            }
          >
            تصدير Excel
          </Button>
        </div>
      }
    />
  );
}

/* ============================ ربح حسب الفئة ============================ */

const catColumns: ColumnDef<CatRow, unknown>[] = [
  { accessorKey: "categoryName", header: "الفئة" },
  {
    accessorKey: "revenue",
    header: "الإيراد",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "cost",
    header: "التكلفة",
    cell: (c) => <span className="tabular-nums text-muted-foreground" dir="ltr">{fmt(c.getValue() as string)}</span>,
  },
  {
    accessorKey: "profit",
    header: "الربح",
    cell: (c) => {
      const v = c.getValue() as string;
      const cls = D(v).gte(0) ? "text-money-positive" : "text-money-negative";
      return <span className={`tabular-nums font-medium ${cls}`} dir="ltr">{fmt(v)}</span>;
    },
  },
  {
    accessorKey: "marginPct",
    header: "هامش %",
    cell: (c) => <span className="tabular-nums" dir="ltr">{fmt(c.getValue() as string)}%</span>,
  },
  {
    accessorKey: "itemsCount",
    header: "عدد البنود",
    cell: (c) => <span className="tabular-nums" dir="ltr">{c.getValue() as number}</span>,
  },
];

const COST_KEYS_CAT = new Set(["cost", "profit", "marginPct"]);

function CategoryProfitTab({
  rows,
  isLoading,
  error,
  onRetry,
  from,
  to,
  showCost,
}: {
  rows: CatRow[];
  isLoading: boolean;
  error?: unknown;
  onRetry?: () => void;
  from: string;
  to: string;
  showCost: boolean;
}) {
  const cols = useMemo(
    () => showCost ? catColumns : catColumns.filter((c) => !COST_KEYS_CAT.has((c as { accessorKey?: string }).accessorKey ?? "")),
    [showCost],
  );
  return (
    <DataTable
      columns={cols}
      data={rows}
      searchPlaceholder="بحث في الفئات…"
      loading={isLoading}
      error={error}
      onRetry={onRetry}
      emptyText="لا بيانات في هذا النطاق."
      toolbar={
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              printReportDoc({
                title: "ربحية المبيعات حسب الفئة",
                orientation: "landscape",
                headerExtra: [{ label: "الفترة", value: `${from} — ${to}` }],
                columns: [
                  { key: "categoryName", label: "الفئة" },
                  { key: "revenue", label: "الإيراد", align: "left" },
                  ...(showCost ? [
                    { key: "cost", label: "التكلفة", align: "left" as const },
                    { key: "profit", label: "الربح", align: "left" as const },
                    { key: "marginPct", label: "هامش %", align: "left" as const },
                  ] : []),
                  { key: "itemsCount", label: "عدد البنود", align: "center" },
                ],
                rows: rows.map((r) => ({
                  categoryName: r.categoryName,
                  revenue: fmt(r.revenue),
                  ...(showCost ? {
                    cost: fmt(r.cost),
                    profit: fmt(r.profit),
                    marginPct: `${fmt(r.marginPct)}%`,
                  } : {}),
                  itemsCount: String(r.itemsCount),
                })),
              })
            }
          >
            <Printer aria-hidden className="size-4" /> طباعة A4
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!rows.length}
            onClick={() =>
              exportRows(rows, {
                filename: `ربح-حسب-الفئة-${from}-${to}`,
                columns: [
                  { key: "categoryName", header: "الفئة" },
                  { key: "revenue", header: "الإيراد", map: (r) => D(r.revenue).toNumber() },
                  ...(showCost ? [
                    { key: "cost" as const, header: "التكلفة", map: (r: CatRow) => D(r.cost).toNumber() },
                    { key: "profit" as const, header: "الربح", map: (r: CatRow) => D(r.profit).toNumber() },
                    { key: "marginPct" as const, header: "هامش %", map: (r: CatRow) => D(r.marginPct).toNumber() },
                  ] : []),
                  { key: "itemsCount", header: "عدد البنود" },
                ],
              })
            }
          >
            تصدير Excel
          </Button>
        </div>
      }
    />
  );
}
