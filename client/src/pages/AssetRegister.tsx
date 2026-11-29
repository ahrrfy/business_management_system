import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { FilterField, ListToolbar } from "@/components/list";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { AssetStatusBadge, CategoryIcon, iqd } from "@/lib/assets/ui";
import { assetSettlementPresentation } from "@/lib/assetAccrualStatus";
import { ASSET_CATEGORIES, ASSET_STATUSES, assetCategoryLabel, assetStatusLabel } from "@shared/assets";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { ImportDialog } from "@/components/import/ImportDialog";
import { ASSET_FIELDS, ASSET_IMPORT_META } from "@/lib/importFields";
import type { AssetImportRow } from "@/lib/importTypes";
import { notify } from "@/lib/notify";
import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import { selectClsSm } from "@/lib/ui/formStyles";
import { Printer } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { D } from "@/lib/money";


function initials(name?: string | null): string {
  if (!name) return "؟";
  const parts = name.trim().split(/\s+/);
  return (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "");
}

/** صفُّ سجلّ الأصول — مشتقٌّ من عقد `assets.list` فلا ينجرف عن الخادم. */
type AssetRow = RouterOutputs["assets"]["list"][number];

const assetColumns: ColumnDef<AssetRow, unknown>[] = [
  { id: "code", header: "الرمز", accessorFn: (r) => r.code, meta: { kind: "code", width: "id" }, cell: ({ row }) => row.original.code },
  {
    id: "name",
    header: "الأصل",
    accessorFn: (r) => r.name,
    meta: { width: "wide" },
    cell: ({ row }) => (
      <div className="flex items-center gap-2">
        <CategoryIcon category={row.original.category} />
        <div>
          <div className="font-medium">{row.original.name}</div>
          {row.original.serial && (
            <div className="text-xs text-muted-foreground" dir="ltr">{row.original.serial}</div>
          )}
        </div>
      </div>
    ),
  },
  {
    id: "branch",
    header: "الفرع / الموقع",
    accessorFn: (r) => r.branchName ?? "",
    cell: ({ row }) => (
      <div className="text-xs">
        {row.original.branchName ?? "—"}
        <div className="text-muted-foreground">{row.original.location ?? ""}</div>
      </div>
    ),
  },
  {
    id: "custodian",
    header: "العهدة",
    accessorFn: (r) => r.custodianName ?? "",
    meta: { width: "actor" },
    cell: ({ row }) =>
      row.original.custodianName ? (
        <div className="flex items-center gap-1.5">
          <span className="inline-flex size-6 items-center justify-center rounded-full bg-primary/10 text-primary text-[10px] font-semibold">
            {initials(row.original.custodianName)}
          </span>
          <span className="text-xs">{row.original.custodianName}</span>
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">بلا عهدة</span>
      ),
  },
  { id: "purchaseDate", header: "تاريخ الشراء", accessorFn: (r) => r.purchaseDate, meta: { kind: "date" }, cell: ({ row }) => row.original.purchaseDate },
  { id: "purchaseValue", header: "قيمة الشراء", accessorFn: (r) => iqd(r.purchaseValue), meta: { kind: "money" }, cell: ({ row }) => iqd(row.original.purchaseValue) },
  {
    id: "openingDepreciation",
    header: "إهلاك ما قبل النظام",
    accessorFn: (r) => iqd((r as any).openingDepreciation ?? 0),
    meta: { kind: "money" },
    cell: ({ row }) => <span className="tabular-nums" dir="ltr">{iqd((row.original as any).openingDepreciation ?? 0)}</span>,
  },
  {
    id: "accumulated",
    header: "مجمع الإهلاك",
    accessorFn: (r) => iqd(r.accumulated ?? 0),
    meta: { kind: "money" },
    cell: ({ row }) => <span className="tabular-nums" dir="ltr">{iqd(row.original.accumulated ?? 0)}</span>,
  },
  {
    id: "bookValue",
    header: "القيمة الدفترية",
    accessorFn: (r) => iqd(r.bookValue),
    meta: { kind: "money" },
    cell: ({ row }) => <span className="font-medium">{iqd(row.original.bookValue)}</span>,
  },
  {
    id: "status",
    header: "الحالة / التسوية",
    // التسمية العربية لا الرمز الخامّ: «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
    accessorFn: (r) => assetStatusLabel(r.status),
    meta: { kind: "status" },
    cell: ({ row }) => {
      const a = row.original;
      const settlement = a.settlementStatus ? assetSettlementPresentation(a.settlementStatus) : null;
      const badge =
        settlement?.tone === "active"
          ? "badge-status-active"
          : settlement?.tone === "cancelled"
            ? "badge-status-cancelled"
            : "badge-status-pending";
      return (
        <div className="flex flex-col items-center gap-1">
          <AssetStatusBadge status={a.status} />
          {settlement && (
            // Popover بدل title (نمط ٢٤/٨، Codex #764): متاحٌ باللمس/التركيز.
            // DataTable يتجاهل نقرَ الأزرار فلا يفتح onRowClick تفاصيلَ الأصل من هنا.
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={`شرح تسوية الاقتناء: ${settlement.label}`}
                  className={`${badge} rounded-full px-2 py-0.5 text-xs cursor-help outline-none focus-visible:ring-1 focus-visible:ring-ring hover:opacity-80`}
                >
                  {settlement.label}
                </button>
              </PopoverTrigger>
              <PopoverContent side="top" className="max-w-xs text-xs">
                {settlement.detail}
              </PopoverContent>
            </Popover>
          )}
        </div>
      );
    },
  },
];

export default function AssetRegister() {
  const { can } = useCatalogPeopleOperationAccess();
  const [, navigate] = useLocation();
  // مرآة الخادم: `assets.create = assetWrite` (assets:FULL) — server/routers/assetsRouter.ts:133.
  // إخفاءُ زرّ «أصل جديد» على القرّاء (تبويب managerOnly لكن `assets:FULL` قد يُمنح بـoverride).
  const me = trpc.auth.me.useQuery();
  const canWrite = can("assets.create", !!me.data?.role && moduleAccessAllowed(
    me.data.role as RoleKey,
    (me.data.permissionsOverride ?? null) as PermissionMap | null,
    "assets",
    "FULL",
    ["manager"],
  ));
  const [f, setF, resetF] = useUrlFilters({ q: "", category: "", branchId: "", status: "", includeDisposed: "" });
  const [importOpen, setImportOpen] = useState(false);
  const utils = trpc.useUtils();
  const importMut = trpc.assets.import.useMutation();

  const opts = trpc.assets.formOptions.useQuery(undefined, { enabled: can("assets.formOptions") });
  const report = trpc.assets.registerReport.useQuery({
    category: (f.category || undefined) as never,
    branchId: f.branchId ? Number(f.branchId) : undefined,
    status: (f.status || undefined) as never,
    includeDisposed: f.includeDisposed === "1",
    q: f.q.trim() || undefined,
  }, { enabled: can("assets.registerReport") });
  const list = trpc.assets.list.useQuery({
    category: (f.category || undefined) as never,
    branchId: f.branchId ? Number(f.branchId) : undefined,
    status: (f.status || undefined) as never,
    includeDisposed: f.includeDisposed === "1",
  }, { enabled: can("assets.list") });

  const rows = useMemo(() => {
    const all = list.data ?? [];
    const needle = f.q.trim().toLowerCase();
    if (!needle) return all;
    return all.filter((a) =>
      [a.code, a.name, a.serial, a.custodianName, a.location].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)),
    );
  }, [list.data, f.q]);

  const activeFilterCount = [f.category, f.branchId, f.status, f.includeDisposed].filter(Boolean).length;
  const filtersActive = activeFilterCount > 0 || f.q.trim() !== "";

  function onPrintRegister() {
    if (rows.length === 0 || list.isLoading || list.isError) return;
    const totalCost = rows.reduce((acc, r) => acc.add(D(r.purchaseValue ?? 0)), D(0));
    const totalOpeningDep = rows.reduce((acc, r) => acc.add(D((r as any).openingDepreciation ?? 0)), D(0));
    const totalAccumulated = rows.reduce((acc, r) => acc.add(D(r.accumulated ?? 0)), D(0));
    const totalSystemDep = rows.reduce((acc, r) => {
      const diff = D(r.accumulated ?? 0).sub(D((r as any).openingDepreciation ?? 0));
      return acc.add(diff.gt(0) ? diff : D(0));
    }, D(0));
    const totalBookValue = rows.reduce(
      (acc, r) => acc.add(r.status === "disposed" || r.status === "retired" ? D(0) : D(r.bookValue ?? 0)),
      D(0),
    );

    printReportDoc({
      title: "سجلّ الأصول الثابتة والإهلاك",
      orientation: "landscape",
      headerExtra: [
        { label: "الفئة", value: f.category ? assetCategoryLabel(f.category as any) : "كل الفئات" },
        { label: "الفرع", value: f.branchId ? (opts.data?.branches.find((b) => String(b.id) === f.branchId)?.name ?? f.branchId) : "كل الفروع" },
        { label: "الحالة", value: f.status ? assetStatusLabel(f.status as any) : "كل الحالات" },
        { label: "يشمل المُستبعَد", value: f.includeDisposed === "1" ? "نعم" : "لا" },
        ...(f.q.trim() ? [{ label: "البحث", value: f.q.trim() }] : []),
      ],
      columns: [
        { key: "code", label: "الرمز" },
        { key: "name", label: "الأصل" },
        { key: "category", label: "الفئة" },
        { key: "branchName", label: "الفرع / الموقع" },
        { key: "custodianName", label: "العهدة" },
        { key: "purchaseDate", label: "تاريخ الشراء" },
        { key: "purchaseValue", label: "قيمة الشراء", align: "left" },
        { key: "accumulated", label: "مجمع الإهلاك", align: "left" },
        { key: "bookValue", label: "القيمة الدفترية", align: "left" },
        { key: "status", label: "الحالة" },
      ],
      rows: rows.map((r) => ({
        code: r.code,
        name: r.name,
        category: assetCategoryLabel(r.category),
        branchName: [r.branchName, r.location].filter(Boolean).join(" — ") || "—",
        custodianName: r.custodianName ?? "بلا عهدة",
        purchaseDate: String(r.purchaseDate),
        purchaseValue: iqd(r.purchaseValue),
        accumulated: iqd(r.accumulated ?? 0),
        bookValue: iqd(r.bookValue),
        status: assetStatusLabel(r.status),
      })),
      summary: [
        { label: "إجمالي التكلفة التاريخية", value: `${iqd(totalCost.toFixed(2))} د.ع` },
        { label: "إهلاك ما قبل النظام", value: `${iqd(totalOpeningDep.toFixed(2))} د.ع` },
        { label: "إهلاك النظام المرحل", value: `${iqd(totalSystemDep.toFixed(2))} د.ع` },
        { label: "إجمالي مجمع الإهلاك", value: `${iqd(totalAccumulated.toFixed(2))} د.ع` },
        { label: "صافي القيمة الدفترية", value: `${iqd(totalBookValue.toFixed(2))} د.ع`, large: true, bold: true },
      ],
    });
  }

  return (
    <div className="space-y-2">
      {report.data?.kpis && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
          <Card className="px-2.5 py-1.5 bg-card/60">
            <div className="text-muted-foreground text-[11px] leading-tight">إجمالي التكلفة التاريخية</div>
            <div className="text-sm font-bold tabular-nums text-foreground" dir="ltr">
              {iqd(report.data.kpis.totalCost)} <span className="text-[11px] font-normal text-muted-foreground">د.ع</span>
            </div>
          </Card>
          <Card className="px-2.5 py-1.5 bg-card/60">
            <div className="text-muted-foreground text-[11px] leading-tight">إهلاك ما قبل النظام</div>
            <div className="text-sm font-bold tabular-nums text-foreground" dir="ltr">
              {iqd(report.data.kpis.totalOpeningDepreciation)} <span className="text-[11px] font-normal text-muted-foreground">د.ع</span>
            </div>
          </Card>
          <Card className="px-2.5 py-1.5 bg-card/60">
            <div className="text-muted-foreground text-[11px] leading-tight">إهلاك النظام المرحل</div>
            <div className="text-sm font-bold tabular-nums text-foreground" dir="ltr">
              {iqd(report.data.kpis.totalSystemDepreciation)} <span className="text-[11px] font-normal text-muted-foreground">د.ع</span>
            </div>
          </Card>
          <Card className="px-2.5 py-1.5 bg-card/60">
            <div className="text-muted-foreground text-[11px] leading-tight">إجمالي مجمع الإهلاك</div>
            <div className="text-sm font-bold tabular-nums text-foreground" dir="ltr">
              {iqd(report.data.kpis.totalAccumulatedDepreciation)} <span className="text-[11px] font-normal text-muted-foreground">د.ع</span>
            </div>
          </Card>
          <Card className="px-2.5 py-1.5 bg-card/60">
            <div className="text-muted-foreground text-[11px] leading-tight">صافي القيمة الدفترية</div>
            <div className="text-sm font-bold tabular-nums text-primary" dir="ltr">
              {iqd(report.data.kpis.totalNetBookValue)} <span className="text-[11px] font-normal text-muted-foreground">د.ع</span>
            </div>
          </Card>
        </div>
      )}

      <Card>
        <CardHeader>
          <ListToolbar
            title="سجلّ الأصول"
            pageTitle
            count={rows.length}
            loading={list.isLoading}
            search={{ value: f.q, onChange: (v) => setF({ q: v }), placeholder: "بحث (اسم/رمز/تسلسلي/عهدة/موقع)" }}
            activeFilterCount={activeFilterCount}
            onResetFilters={filtersActive ? resetF : undefined}
            onRefresh={() => list.refetch()}
            refreshing={list.isFetching}
            filters={
              <>
                {/* FilterField يُظهر التسمية دائماً بصرياً — aria-label وحده لا يُرى إلا في قارئ الشاشة
                    فيضيع معنى الحقل للمستخدم البصريّ عند الاختيار (نمط PR #559/#566). */}
                <FilterField label="الفئة">
                  <AppSelect className="h-9" value={f.category} onValueChange={(next) => setF({ category: next })} aria-label="الفئة">
                    <option value="">كل الفئات</option>
                    {ASSET_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </AppSelect>
                </FilterField>
                <FilterField label="الفرع">
                  <AppSelect className="h-9" value={f.branchId} onValueChange={(next) => setF({ branchId: next })} aria-label="الفرع">
                    <option value="">كل الفروع</option>
                    {(opts.data?.branches ?? []).map((b) => <option key={b.id} value={String(b.id)}>{b.name}</option>)}
                  </AppSelect>
                </FilterField>
                <FilterField label="الحالة">
                  <AppSelect className="h-9" value={f.status} onValueChange={(next) => setF({ status: next })} aria-label="الحالة">
                    <option value="">كل الحالات</option>
                    {ASSET_STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </AppSelect>
                </FilterField>
                <label className="flex items-center gap-2 h-8 text-sm self-end">
                  <input type="checkbox" className="size-4" checked={f.includeDisposed === "1"} onChange={(e) => setF({ includeDisposed: e.target.checked ? "1" : "" })} />
                  <span className="text-muted-foreground">يشمل المُستبعَد</span>
                </label>
              </>
            }
            exportSpec={{
              filename: "الأصول",
              rows,
              columns: [
                { key: "code", header: "الرمز" },
                { key: "name", header: "الأصل" },
                { key: "category", header: "الفئة", map: (r) => assetCategoryLabel(r.category) },
                { key: "serial", header: "الرقم التسلسلي", map: (r) => r.serial ?? "" },
                { key: "branchName", header: "الفرع", map: (r) => r.branchName ?? "" },
                { key: "location", header: "الموقع", map: (r) => r.location ?? "" },
                { key: "custodianName", header: "العهدة", map: (r) => r.custodianName ?? "" },
                { key: "purchaseDate", header: "تاريخ الشراء", map: (r) => String(r.purchaseDate) },
                { key: "purchaseValue", header: "قيمة الشراء", map: (r) => Number(r.purchaseValue) },
                { key: "openingDepreciation", header: "إهلاك ما قبل النظام", map: (r) => Number((r as any).openingDepreciation ?? 0) },
                { key: "accumulated", header: "مجمع الإهلاك", map: (r) => Number(r.accumulated ?? 0) },
                { key: "bookValue", header: "القيمة الدفترية", map: (r) => r.bookValue },
                { key: "status", header: "الحالة", map: (r) => assetStatusLabel(r.status) },
                { key: "settlementStatus", header: "تسوية الاقتناء", map: (r) => assetSettlementPresentation(r.settlementStatus).label },
              ],
            }}
            onImport={can("assets.import", canWrite) ? () => setImportOpen(true) : undefined}
            importLabel="استيراد أصول"
            actions={
              <Button variant="outline" size="sm" onClick={onPrintRegister} disabled={rows.length === 0 || list.isLoading || list.isError}>
                <Printer className="size-4 ml-1" /> طباعة السجل
              </Button>
            }
            add={canWrite ? { href: "/assets/new", label: "أصل جديد" } : undefined}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            columns={assetColumns}
            data={rows}
            /* البحث في ListToolbar أعلاه (يغذّي rows) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={filtersActive}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => list.refetch() }}
            onRowClick={(a) => navigate(`/assets/${a.id}`)}
            emptyState={canWrite ? "لا أصول بعد — أضِف أوّل أصل بزرّ «أصل جديد» أعلاه." : "لا أصول بعد."}
            emptyFilteredState={
              <div className="space-y-2">
                <div>لا أصول مطابقة للفلاتر الحالية.</div>
                <Button variant="outline" size="sm" onClick={resetF}>
                  {FILTER_LABELS.reset}
                </Button>
              </div>
            }
          />
        </CardContent>
      </Card>

      <ImportDialog<AssetImportRow>
        open={importOpen}
        onOpenChange={setImportOpen}
        title="استيراد أصول ثابتة من Excel/CSV"
        entityName="أصل"
        fields={ASSET_FIELDS}
        meta={ASSET_IMPORT_META}
        onImport={async (rows, ctx) => {
          const res = await importMut.mutateAsync({
            rows: rows.map((r) => ({
              ...r,
              rowNumber: r.rowNumber,
            })),
            options: {
              dryRun: ctx.options?.dryRun ?? false,
              skipFailed: ctx.options?.skipFailed ?? false,
            },
          });
          return res;
        }}
        onDone={(s) => {
          if (s.created > 0) {
            notify.ok(`تم استيراد ${s.created} أصلاً بنجاح مع قيد افتتاحي مجمع`);
            utils.assets.list.invalidate();
            utils.assets.registerReport.invalidate();
            utils.assets.dashboard.invalidate();
          }
        }}
      />
    </div>
  );
}
