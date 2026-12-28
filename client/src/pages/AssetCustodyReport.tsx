import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AppSelect } from "@/components/ui/AppSelect";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { ListToolbar } from "@/components/list";
import { LoadingState, ErrorState } from "@/components/PageState";
import { CategoryIcon, StatCard, iqd } from "@/lib/assets/ui";
import { D } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { printCustodyAck } from "@/lib/assets/print";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printCustodyHandoverThermal } from "@/lib/printing/thermalAdminReceipts";
import { errMsg, notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { assetCategoryLabel } from "@shared/assets";
import { ChevronDown, ChevronLeft, Package, Printer, Receipt, ShieldCheck, Users, Wallet } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import { Link } from "wouter";

/** هل نصّ الاحتواء يطابق البحث؟ فارغ ⇒ يمرّ الجميع. */
function textMatches(needle: string, ...vals: (string | null | undefined)[]): boolean {
  if (!needle) return true;
  return vals.some((v) => v != null && String(v).toLowerCase().includes(needle));
}

/** صفُّ «أصل بلا عهدة» — مشتقٌّ من عقد `assets.custodyReport` فلا ينجرف عن الخادم. */
type UnassignedAssetRow = RouterOutputs["assets"]["custodyReport"]["unassigned"][number];

const unassignedColumns: ColumnDef<UnassignedAssetRow, unknown>[] = [
  {
    id: "name",
    header: "الأصل",
    accessorFn: (r) => r.name,
    meta: { width: "wide" },
    cell: ({ row }) => (
      <Link href={`/assets/${row.original.id}`} className="flex items-center gap-1.5 hover:text-primary">
        <CategoryIcon category={row.original.category} />
        {row.original.name}
      </Link>
    ),
  },
  { id: "code", header: "الرمز", accessorFn: (r) => r.code ?? "", meta: { kind: "code", width: "id" }, cell: ({ row }) => row.original.code },
  { id: "branch", header: "الفرع", accessorFn: (r) => r.branchName ?? "—", cell: ({ row }) => row.original.branchName ?? "—" },
  // `accessorFn` نصُّ العرض (للنسخ) ⇒ `sortingFn` صريحٌ بـDecimal: الفرز الافتراضيّ نصّيّ
  // فيقرأ «1,234» أصغر من «999» ويقلب ترتيب القيم الدفترية.
  { id: "bookValue", header: "القيمة الدفترية", accessorFn: (r) => iqd(r.bookValue), meta: { kind: "money" }, sortDescFirst: true, sortingFn: (a, b) => D(a.original.bookValue ?? 0).cmp(D(b.original.bookValue ?? 0)), cell: ({ row }) => iqd(row.original.bookValue) },
];

export default function AssetCustodyReport() {
  const { can } = useCatalogPeopleOperationAccess();
  const q = trpc.assets.custodyReport.useQuery(undefined, { enabled: can("assets.custodyReport") });
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [search, setSearch] = useState("");
  const [branchId, setBranchId] = useState("");

  const toggle = (id: number) => setOpen((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });

  // فروع مُشتقّة من الأصول الفعلية الظاهرة بالتقرير — لا endpoint مخصّص لهذا التقرير.
  const branchOptions = useMemo(() => {
    if (!q.data) return [] as { id: number; name: string }[];
    const map = new Map<number, string>();
    for (const e of q.data.byEmployee) for (const i of e.items) if (i.branchId != null) map.set(i.branchId, i.branchName ?? `فرع #${i.branchId}`);
    for (const a of q.data.unassigned) if (a.branchId != null) map.set(a.branchId, a.branchName ?? `فرع #${a.branchId}`);
    return Array.from(map.entries()).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "ar"));
  }, [q.data]);

  // العهد مصفّاة حسب البحث/الفرع — يُعاد احتساب العدّ/القيمة من الأصول الباقية فقط بعد الفلترة،
  // وموظفٌ اسمه مطابق للبحث يُبقي كل أصوله (لا يشترط تطابق اسم الصنف نفسه).
  const filteredByEmployee = useMemo(() => {
    if (!q.data) return [];
    const needle = search.trim().toLowerCase();
    const bId = branchId ? Number(branchId) : null;
    return q.data.byEmployee
      .map((e) => {
        const empMatch = textMatches(needle, e.employeeName);
        const items = e.items.filter((i) => (bId == null || i.branchId === bId) && (empMatch || textMatches(needle, i.name, i.code, i.serial)));
        return { ...e, items, count: items.length, value: items.reduce((s, i) => s + i.bookValue, 0) };
      })
      .filter((e) => e.items.length > 0);
  }, [q.data, search, branchId]);

  const filteredUnassigned = useMemo(() => {
    if (!q.data) return [];
    const needle = search.trim().toLowerCase();
    const bId = branchId ? Number(branchId) : null;
    return q.data.unassigned.filter((a) => (bId == null || a.branchId === bId) && textMatches(needle, a.name, a.code, a.serial));
  }, [q.data, search, branchId]);

  const filtersActive = search.trim() !== "" || branchId !== "";

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState message={errMsg(q.error)} onRetry={() => q.refetch()} />;
  const d = q.data!;

  const totalAssets = filteredByEmployee.reduce((s, e) => s + e.count, 0);
  const totalValue = filteredByEmployee.reduce((s, e) => s + e.value, 0);

  // قائمة مسطّحة (بعد الفلترة) للتصدير/الطباعة — الكل لا الصفحة المعروضة فقط (لا ترقيم هنا أصلاً).
  const flat = [
    ...filteredByEmployee.flatMap((e) =>
      e.items.map((i) => ({
        employee: e.employeeName ?? "موظف",
        asset: i.name,
        code: i.code ?? "",
        category: assetCategoryLabel(i.category),
        branch: i.branchName ?? "—",
        value: i.bookValue,
      })),
    ),
    ...filteredUnassigned.map((a) => ({
      employee: "غير مُسنَد",
      asset: a.name,
      code: a.code ?? "",
      category: assetCategoryLabel(a.category),
      branch: a.branchName ?? "—",
      value: a.bookValue,
    })),
  ];
  const flatValueTotal = flat.reduce((s, r) => s + Number(r.value), 0);

  function onPrint() {
    const ok = printReportDoc({
      title: "تقرير العهد",
      headerExtra: [
        { label: "الفرع", value: branchId ? (branchOptions.find((b) => b.id === Number(branchId))?.name ?? "—") : "الكل" },
        { label: "بحث", value: search.trim() || "—" },
      ],
      columns: [
        { key: "employee", label: "الموظف" },
        { key: "asset", label: "الأصل" },
        { key: "code", label: "الرمز" },
        { key: "category", label: "الفئة" },
        { key: "branch", label: "الفرع" },
        { key: "value", label: "القيمة الدفترية", align: "left" },
      ],
      rows: flat.map((r) => ({ ...r, value: iqd(r.value) })),
      summary: [
        { label: "عدد الأصول", value: iqd(flat.length) },
        { label: "إجمالي القيمة الدفترية", value: `${iqd(flatValueTotal)} د.ع`, large: true, bold: true },
      ],
      emptyText: "لا عهد مطابقة للفلاتر.",
    });
    if (!ok) notify.err("اسمح بالنوافذ المنبثقة للطباعة");
  }

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <StatCard label="موظفون لديهم عهد" value={iqd(filteredByEmployee.length)} icon={Users} />
        <StatCard label="أصول تحت العهدة" value={iqd(totalAssets)} icon={ShieldCheck} />
        <StatCard label="إجمالي القيمة الدفترية" value={iqd(totalValue)} icon={Wallet} sub="د.ع" />
        <StatCard label="أصول بلا عهدة" value={iqd(filteredUnassigned.length)} icon={Package} />
      </div>

      <Card>
        <CardHeader>
          <ListToolbar
            title="تقرير العهد"
            pageTitle
            count={filteredByEmployee.length}
            search={{ value: search, onChange: setSearch, placeholder: "بحث (موظف/أصل/رمز/تسلسلي)" }}
            filters={
              <AppSelect aria-label="تصفية حسب الفرع" value={branchId} onValueChange={setBranchId} className="h-8 w-40" size="sm" placeholder="كل الفروع">
                <option value="">كل الفروع</option>
                {branchOptions.map((b) => <option key={b.id} value={String(b.id)}>{b.name}</option>)}
              </AppSelect>
            }
            onResetFilters={filtersActive ? () => { setSearch(""); setBranchId(""); } : undefined}
            onPrint={onPrint}
            printLabel="طباعة / PDF"
            exportSpec={{
              filename: "تقرير-العهد",
              rows: flat,
              columns: [
                { key: "employee", header: "الموظف" },
                { key: "asset", header: "الأصل" },
                { key: "code", header: "الرمز" },
                { key: "category", header: "الفئة" },
                { key: "branch", header: "الفرع" },
                { key: "value", header: "القيمة الدفترية", map: (r) => Number(r.value) },
              ],
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <ScrollTableShell bordered={false}>
          <table className="w-full text-sm">
            <thead className="bg-muted/50"><tr>
              <th className="p-2 w-8"><span className="sr-only">توسيع التفاصيل</span></th>
              <th className="p-2">الموظف</th>
              <th className="p-2 text-center">عدد الأصول</th>
              <th className="p-2 text-right">القيمة الدفترية</th>
              <th className="p-2 text-center">إقرار</th>
            </tr></thead>
            <tbody>
              {filteredByEmployee.map((e) => (
                <Fragment key={e.employeeId}>
                  <tr className="border-t hover:bg-accent/50 cursor-pointer" onClick={() => toggle(e.employeeId)}>
                    <td className="p-2 text-muted-foreground">
                      <button
                        type="button"
                        aria-expanded={open.has(e.employeeId)}
                        aria-label={`تفاصيل عهد ${e.employeeName ?? "موظف"}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          toggle(e.employeeId);
                        }}
                        className="inline-flex size-6 items-center justify-center rounded hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {open.has(e.employeeId) ? <ChevronDown aria-hidden className="size-4" /> : <ChevronLeft aria-hidden className="size-4" />}
                      </button>
                    </td>
                    <td className="p-2 font-medium">{e.employeeName ?? "موظف"}</td>
                    <td className="p-2 text-center tabular-nums">{e.count}</td>
                    <td className="p-2 text-right tabular-nums font-medium" dir="ltr">{iqd(e.value)}</td>
                    <td className="p-2 text-center">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            printCustodyAck({
                              employeeName: e.employeeName ?? "موظف",
                              items: e.items.map((i) => ({ code: i.code, name: i.name, serial: i.serial, bookValue: i.bookValue })),
                            });
                          }}
                        >
                          <Printer aria-hidden className="size-3.5" /> A4
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={async (ev) => {
                            ev.stopPropagation();
                            const res = await printCustodyHandoverThermal({
                              reference: `EMP-${e.employeeId}`,
                              employeeName: e.employeeName ?? "موظف",
                              branchName: branchId
                                ? (branchOptions.find((b) => b.id === Number(branchId))?.name ?? null)
                                : null,
                              date: fmtDate(new Date()),
                              items: e.items.map((i) => ({
                                name: i.name,
                                code: i.code,
                                serial: i.serial,
                                value: i.bookValue,
                              })),
                            });
                            if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                          }}
                        >
                          <Receipt aria-hidden className="size-3.5" /> 80مم
                        </Button>
                      </div>
                    </td>
                  </tr>
                  {open.has(e.employeeId) && (
                    <tr className="bg-muted/20">
                      <td colSpan={5} className="p-0">
                        <table className="w-full text-xs">
                          <tbody>
                            {e.items.map((i) => (
                              <tr key={i.id} className="border-t border-border/40">
                                <td className="p-2 ps-10"><Link href={`/assets/${i.id}`} className="flex items-center gap-1.5 hover:text-primary"><CategoryIcon category={i.category} />{i.name}</Link></td>
                                <td className="p-2 font-mono" dir="ltr">{i.code}</td>
                                <td className="p-2 text-muted-foreground">{i.location ?? "—"}</td>
                                <td className="p-2 text-right tabular-nums" dir="ltr">{iqd(i.bookValue)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {filteredByEmployee.length === 0 && (
                <tr><td colSpan={5} className="p-6 text-center text-muted-foreground">{d.byEmployee.length === 0 ? "لا عهد مُسندة حالياً." : "لا نتائج مطابقة للفلاتر."}</td></tr>
              )}
            </tbody>
          </table>
          </ScrollTableShell>
        </CardContent>
      </Card>

      {d.unassigned.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">أصول بلا عهدة ({filteredUnassigned.length})</CardTitle></CardHeader>
          <CardContent className="p-0">
            {/* مُضمَّن: العنوان والعدّ في رأس البطاقة أعلاه، والبحث/الفرع في شريط الأدوات الذي يغذّي الصفوف. */}
            <DataTable<UnassignedAssetRow>
              embedded
              searchable={false}
              pageSize={Infinity}
              externalFiltersActive={filtersActive}
              columns={unassignedColumns}
              data={filteredUnassigned}
              emptyText="لا نتائج مطابقة للفلاتر."
              emptyFilteredState="لا نتائج مطابقة للفلاتر."
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
