import { INVENTORY_MOVEMENT_LABEL as MTYPE_LABEL } from "@shared/inventoryTerms";
// بطاقة المنتج (Kardex) — حركات متغيّر واحد زمنياً مع رصيد متحرّك.
// منتقي المتغيّر يعيد استعمال trpc.catalog.posList (نفس بحث الكاشير/حركات المخزون) + فلتر فرع + فترة اختيارية.
// عرض: ترويسة المتغيّر + مؤشّرات (رصيد افتتاحي/ختامي) + جدول (تاريخ/نوع/كمية بإشارة/رصيد/مرجع) + تصدير/طباعة.
import { useEffect, useMemo, useState } from "react";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { Link } from "wouter";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, DEFAULT_PERIOD, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Button } from "@/components/ui/button";
import { ArrowUpRight } from "lucide-react";
import { fmtDateTime } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { fmtInt, formatQuantity } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { notify } from "@/lib/notify";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { LoadingState, ErrorState } from "@/components/PageState";
import { MovementSource, movementSourceText } from "@/components/inventory/MovementSource";

import { fetchAllPaged } from "@/lib/fetchAllRows";
import { variantDisplayName } from "@shared/variantDisplay";

type PosRow = RouterOutputs["catalog"]["posList"][number];
type LedgerRow = RouterOutputs["reports"]["itemLedger"]["rows"][number];


const POSITIVE = new Set(["IN", "RETURN", "TRANSFER_IN"]);
const NEGATIVE = new Set(["OUT", "TRANSFER_OUT"]);

/** حجم صفحة البطاقة — سقف الخادم ٥٠٠. */
const PAGE_SIZE = 100;

const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** كمية بإشارة للعرض (+/−). الصفر بلا إشارة. */
function signedDisplay(n: number): string {
  if (n > 0) return `+${formatQuantity(n)}`;
  if (n < 0) return `−${formatQuantity(Math.abs(n))}`;
  return formatQuantity(0);
}

function variantLabel(r: {
  productName: string;
  variantName: string | null;
  color: string | null;
  size: string | null;
  variantKind?: string | null;
}): string {
  return variantDisplayName(r);
}

function TypeBadge({ type }: { type: string }) {
  const label = MTYPE_LABEL[type] ?? type;
  const cls = POSITIVE.has(type)
    ? "badge-status-active"
    : NEGATIVE.has(type)
    ? "badge-stock-out"
    : "badge-stock-low";
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${cls}`}>{label}</span>;
}

export default function ItemLedger() {
  const me = trpc.auth.me.useQuery();

  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [usePeriod, setUsePeriod] = useState(false);
  const [pickedBranch, setPickedBranch] = useState<number | "">("");
  const branchId = resolveScopedBranchFilter(me.data, pickedBranch);

  // المتغيّر المختار + بحث المنتقي. `?variantId=` في العنوان (من StockStatus/المنتجات) يفتح
  // بطاقة الصنف مباشرةً — كائنٌ جزئيّ يكفي لبوّابة `picked` (المستهلَكة أدناه كعلمٍ منطقيّ فقط؛
  // بيانات العرض الفعلية تُقرأ من `ledger.data.variant` القادم من الخادم بالمعرّف نفسه).
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<PosRow | null>(() => {
    const v = Number(new URLSearchParams(window.location.search).get("variantId"));
    return Number.isInteger(v) && v > 0 ? ({ variantId: v } as PosRow) : null;
  });

  const branches = trpc.branches.list.useQuery(undefined, { enabled: me.data != null });

  const searchBranchId = branchId ?? (me.data?.branchId != null ? Number(me.data.branchId) : (branches.data?.[0]?.id != null ? Number(branches.data[0].id) : 0));
  const searchResults = trpc.catalog.warehouseList.useQuery(
    { branchId: searchBranchId, tier: "RETAIL", query: search, limit: 200, includeBundles: false },
    { enabled: search.trim().length > 0 && searchBranchId > 0 },
  );

  // صفّ واحد لكل متغيّر (تفضيل وحدة الأساس).
  const searchVariants = useMemo(() => {
    const byVariant = new Map<number, PosRow>();
    for (const r of searchResults.data ?? []) {
      const cur = byVariant.get(r.variantId);
      if (!cur || (r.isBaseUnit && !cur.isBaseUnit)) byVariant.set(r.variantId, r);
    }
    return Array.from(byVariant.values());
  }, [searchResults.data]);

  // الترقيم: بطاقة صنف قديم قد تحمل عشرات الآلاف من الحركات ⇒ صفحة صفحة.
  const [page, setPage] = useState(0);

  // مدخلات الفلترة (بلا limit/offset) — للاستعلام وللتصدير/الطباعة الشاملين.
  const filterInput = useMemo(
    () => ({
      variantId: picked?.variantId ?? 0,
      branchId: branchId ?? undefined,
      from: usePeriod ? period.from : undefined,
      to: usePeriod ? period.to : undefined,
    }),
    [picked?.variantId, branchId, usePeriod, period.from, period.to],
  );

  // أي تغيير في الفلاتر (صنف/فرع/فترة) يعيدنا للصفحة الأولى — وإلا بقي offset قديماً على نطاق
  // أصغر فظهرت صفحة فارغة.
  useEffect(() => { setPage(0); }, [filterInput]);

  const utils = trpc.useUtils();
  const [busy, setBusy] = useState(false);

  const ledger = trpc.reports.itemLedger.useQuery(
    { ...filterInput, limit: PAGE_SIZE, offset: page * PAGE_SIZE },
    { enabled: picked != null && picked.variantId > 0 },
  );

  /** كل صفوف النطاق (لا الصفحة) — للتصدير والطباعة: المستند يجب أن يطابق الفلتر لا العرض. */
  const fetchAllRows = () =>
    fetchAllPaged<LedgerRow>(
      (offset, limit) =>
        utils.reports.itemLedger
          .fetch({ ...filterInput, limit, offset })
          .then((r) => ({ rows: r.rows as LedgerRow[], total: r.total })),
      { pageSize: 500 },
    );

  const rows: LedgerRow[] = ledger.data?.rows ?? [];
  const variant = ledger.data?.variant ?? null;
  const opening = ledger.data?.openingBalance ?? 0;
  const closing = ledger.data?.closingBalance ?? 0;
  const total = ledger.data?.total ?? 0;

  const kpis: KpiItem[] = picked
    ? [
        { label: "رصيد افتتاحي", value: formatQuantity(opening), tone: "info" },
        { label: "رصيد ختامي", value: formatQuantity(closing), tone: "positive" },
        // الإجمالي للنطاق كلّه لا للصفحة المعروضة.
        { label: "عدد الحركات", value: fmtInt(total) },
      ]
    : [];

  const periodLabel = usePeriod ? `${period.from} — ${period.to}` : "كل الفترات";
  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, pickedBranch, "كل الفروع");

  function changePeriod(p: PeriodValue) {
    setPeriod(p);
    setUsePeriod(true);
  }

  async function onExport() {
    if (!total || busy) return;
    setBusy(true);
    try {
      const all = await fetchAllRows();
      exportRows(all, {
        filename: `بطاقة-الصنف-${variant?.sku ?? picked?.variantId ?? ""}`,
        title: "بطاقة حركة الصنف",
        meta: [
          { label: "الفرع", value: branchLabel },
          { label: "الفترة", value: periodLabel },
        ],
        columns: [
          { key: "date", header: "التاريخ والوقت", map: (r) => (r.createdAt ? fmtDateTime(r.createdAt) : r.date) },
          { key: "type", header: "النوع", map: (r) => MTYPE_LABEL[r.type] ?? r.type },
          { key: "signedQty", header: "الكمية", map: (r) => r.signedQty },
          { key: "balance", header: "الرصيد", map: (r) => r.balance },
          {
            key: "reference",
            header: "المرجع",
            map: (r) => (r.stocktakeSource ? movementSourceText(r.stocktakeSource) : (r.reference ?? "")),
          },
        ],
      });
    } finally {
      setBusy(false);
    }
  }

  async function onPrint() {
    if (!total || busy) return;
    if (!reservePrintWindow()) {
      notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة وأعد المحاولة.");
      return;
    }
    setBusy(true);
    try {
      const all = await fetchAllRows();
      const ok = printReportDoc({
        title: "بطاقة حركة الصنف",
        headerExtra: [
          { label: "المنتج", value: variant?.label ?? "—" },
          { label: "رمز الصنف", value: variant?.sku ?? "—" },
          { label: "الفرع", value: branchLabel },
          { label: "الفترة", value: periodLabel },
          { label: "رصيد افتتاحي", value: formatQuantity(opening) },
          { label: "رصيد ختامي", value: formatQuantity(closing) },
        ],
        columns: [
          { key: "date", label: "التاريخ" },
          { key: "type", label: "النوع" },
          { key: "qty", label: "الكمية", align: "left" },
          { key: "balance", label: "الرصيد", align: "left" },
          { key: "ref", label: "المرجع" },
        ],
        rows: all.map((r) => ({
          date: r.createdAt ? fmtDateTime(r.createdAt) : r.date,
          type: MTYPE_LABEL[r.type] ?? r.type,
          qty: signedDisplay(r.signedQty),
          balance: formatQuantity(r.balance),
          ref: r.stocktakeSource ? movementSourceText(r.stocktakeSource) : (r.reference ?? "—"),
        })),
        summary: [
          { label: "رصيد افتتاحي", value: formatQuantity(opening), currency: false },
          { label: "رصيد ختامي", value: formatQuantity(closing), large: true, bold: true, currency: false },
        ],
      });
      if (!ok) releaseReservedPrintWindow();
    } catch (e) {
      releaseReservedPrintWindow();
      notify.err(e);
    } finally {
      setBusy(false);
    }
  }
  /** أعمدة بطاقة الصنف + ذيلٌ يحمل الرصيد الختاميّ تحت عمود الرصيد نفسه. */
  const ledgerColumns = useMemo<ColumnDef<LedgerRow, unknown>[]>(() => [
    {
      id: "date", header: "التاريخ والوقت",
      accessorFn: (r) => (r.createdAt ? fmtDateTime(r.createdAt) : r.date),
      cell: ({ row }) => (
        <span className="text-xs">
          {row.original.createdAt ? fmtDateTime(row.original.createdAt) : row.original.date}
        </span>
      ),
      footer: () => (rows.length ? "الرصيد الختامي" : null),
      meta: { kind: "datetime" },
    },
    {
      id: "type", header: "النوع",
      accessorFn: (r) => r.type,
      cell: ({ row }) => <TypeBadge type={row.original.type} />,
      meta: { kind: "status" },
    },
    {
      id: "signedQty", header: "الكمية",
      accessorFn: (r) => r.signedQty,
      cell: ({ row }) => (
        <span className={row.original.signedQty > 0 ? "font-semibold text-money-positive" : row.original.signedQty < 0 ? "font-semibold text-money-negative" : "font-semibold text-muted-foreground"}>
          {signedDisplay(row.original.signedQty)}
        </span>
      ),
      meta: { kind: "number", align: "start" },
    },
    {
      id: "balance", header: "الرصيد",
      accessorFn: (r) => r.balance,
      cell: ({ row }) => <span className="font-medium">{formatQuantity(row.original.balance)}</span>,
      footer: () => (rows.length ? formatQuantity(closing) : null),
      meta: { kind: "number", align: "start" },
    },
    {
      id: "reference", header: "المرجع",
      accessorFn: (r) =>
        r.stocktakeSource ? movementSourceText(r.stocktakeSource) : (r.reference ?? "—"),
      cell: ({ row }) =>
        row.original.stocktakeSource ? (
          <MovementSource source={row.original.stocktakeSource} />
        ) : (
          <span className="text-xs text-muted-foreground">{row.original.reference ?? "—"}</span>
        ),
      meta: { kind: "text", wrap: true },
    },
  ], [rows.length, closing]);

  return (
    <ReportShell
      title="بطاقة حركة الصنف"
      description="حركات الصنف زمنياً (وارد، صادر، تحويل، تسوية، مرتجع) مع الرصيد المتحرك."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!total || busy}
      printDisabled={!total || busy}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          {/* منتقي المتغيّر */}
          <div className="flex flex-col gap-1 min-w-[260px]">
            <label className="text-2xs text-muted-foreground">الصنف (اسم / رمز الصنف / باركود)</label>
            <div className="relative">
              <UnifiedSearchInput
                barcode={false}
                debounceMs={0}
                value={search}
                onChange={setSearch}
                placeholder="اكتب للبحث…"
              />
              {search.trim() && (searchVariants.length > 0 || searchResults.isFetching) && (
                <div className="absolute z-10 mt-1 w-full bg-popover border rounded-md shadow max-h-60 overflow-auto">
                  {searchResults.isFetching && (
                    <div className="p-2 text-xs text-muted-foreground text-center">جارٍ البحث…</div>
                  )}
                  {searchVariants.map((v) => (
                    <button
                      key={v.variantId}
                      type="button"
                      className="block w-full text-end px-3 py-2 text-sm hover:bg-accent"
                      onClick={() => {
                        setPicked(v);
                        setSearch("");
                      }}
                    >
                      <div className="font-medium">{variantLabel(v)}</div>
                      <div className="text-xs text-muted-foreground font-mono flex justify-between" dir="ltr">
                        <span>{v.sku}</span>
                        <span>متاح {formatQuantity(v.stockBase)}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={pickedBranch === "" ? "" : String(pickedBranch)}
              onValueChange={(next) => setPickedBranch(next ? Number(next) : "")}
              allOptionLabel="كل الفروع"
            />
          </div>

          <PeriodFilter value={period} onChange={changePeriod} />
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground pb-2">
            <input
              type="checkbox"
              checked={usePeriod}
              onChange={(e) => setUsePeriod(e.target.checked)}
            />
            تقييد بالفترة
          </label>
        </div>
      }
    >
      {/* ترويسة المتغيّر المختار */}
      {picked && variant && (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div>
              <div className="font-semibold">{variant.label}</div>
              <div className="text-xs text-muted-foreground font-mono" dir="ltr">{variant.sku}</div>
            </div>
            <div className="flex items-center gap-3">
              <div className="text-xs text-muted-foreground">{branchLabel} · {periodLabel}</div>
              {/* رابطٌ صحيح لشاشة «حركات المخزون» بنفس المتغيّر (بديلاً عن رابطٍ سابقٍ كان يشير
                  لمركز المخزون العام في شاشة أخرى — /inventory بلا تبويب الحركات). */}
              <Button asChild variant="outline" size="sm">
                <Link href={`/inventory-movements?variantId=${picked.variantId}`}>
                  عرض في حركات المخزون
                  <ArrowUpRight aria-hidden className="size-3.5" />
                </Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {!picked ? (
            <p className="p-8 text-center text-sm text-muted-foreground">
              ابحث عن منتج واخترْه لعرض بطاقته.
            </p>
          ) : ledger.isLoading ? (
            <LoadingState />
          ) : ledger.isError ? (
            <ErrorState message="تعذّر تحميل التقرير." onRetry={() => void ledger.refetch()} />
          ) : (
            <DataTable
              columns={ledgerColumns}
              data={rows}
              loading={ledger.isLoading}
              searchable={false}
              errorState={{ isError: ledger.isError, message: "تعذّر تحميل التقرير.", onRetry: () => void ledger.refetch() }}
              emptyText="لا حركات لهذا المنتج في هذا النطاق."
              /*
               * الترقيم خادميّ حصراً (Codex P2 على PR #936): الصفحة الخادمية ١٠٠ صفّ
               * والترقيمُ المحلّيّ الافتراضيّ ٥٠ ⇒ كان يشطر الصفحةَ الواحدة إلى صفحتَين
               * بمُرقِّمٍ داخليّ، بينما المُرقِّم الخارجيّ يقفز ١٠٠ — فيتخطّى الصفوف ٥١-١٠٠
               * **بصمت**. صار مُرقِّمٌ واحدٌ يقود الخادمَ وحدَه.
               */
              serverPagination={{ page, onPageChange: setPage, pageSize: PAGE_SIZE, total }}
            />
          )}
        </CardContent>
      </Card>
    </ReportShell>
  );
}
