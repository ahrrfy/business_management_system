import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { AppSelect } from "@/components/ui/AppSelect";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

import { FilterField, ListToolbar } from "@/components/list";

import { trpc, type RouterOutputs } from "@/lib/trpc";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { EmpAvatar, EmploymentStatusBadge } from "@/lib/hr/ui";
import { CopyInline } from "@/components/CopyButton";
import { EMPLOYMENT_STATUSES, HR_DEPARTMENTS, employmentStatusLabel, fullEmployeeName, payTypeLabel } from "@shared/hr";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { Fingerprint } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { selectClsSm } from "@/lib/ui/formStyles";


// حسم النوع صراحةً (employees.list يُعيد {rows,total}) لتفادي فشل استدلال T في fetchAllPaged.
type Row = RouterOutputs["employees"]["list"]["rows"][number];

export default function Employees() {
  const { can } = useCatalogPeopleOperationAccess();
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  // مرآة بوّابة الخادم: `employees.create` = `hrWrite` (hr:FULL) — server/routers/employeeRouter.ts:154.
  // إخفاء زرّ «موظف جديد» على من لا يستطيع الحفظ (بدل رابطٍ يفتح ثمّ يُرفض عند submit).
  const me = trpc.auth.me.useQuery();
  const canCreate = can("employees.create", !!me.data?.role && moduleAccessAllowed(
    me.data.role as RoleKey,
    (me.data.permissionsOverride ?? null) as PermissionMap | null,
    "hr",
    "FULL",
    ["manager"],
  ));
  // فلاتر محفوظة في querystring (تعيش مع فتح بطاقة موظف والرجوع، وتُشارَك رابطاً).
  const [f, setF, resetF] = useUrlFilters({
    q: "", department: "", branchId: "", status: "", includeInactive: "",
  });
  const [page, setPage] = useState(0);
  const limit = 50;

  const opts = trpc.employees.formOptions.useQuery(undefined, { enabled: can("employees.formOptions") });
  /**
   * «منتهي الخدمة» موظفٌ isActive=false (setEmploymentStatus يطفئه دائماً) — والقائمة الافتراضية
   * تستثني غير النشطين. فلترةُ هذه الحالة بلا تفعيل includeInactive تُعيد صفراً كاذباً دائماً
   * (لا «لا يوجد منتهو خدمة» بل «القائمة لا تسمح لهم بالظهور أصلاً»).
   */
  function setStatus(v: string) {
    setF({ status: v, includeInactive: v === "terminated" ? "1" : f.includeInactive });
    setPage(0);
  }
  const includeInactive = f.includeInactive === "1";
  // مدخلات الفلترة فقط (بلا limit/offset) — تُعاد استعمالها في التصدير الشامل.
  const filterInput = useMemo(
    () => ({
      q: f.q.trim() || undefined,
      department: f.department || undefined,
      branchId: f.branchId ? Number(f.branchId) : undefined,
      status: (f.status || undefined) as never,
      includeInactive,
    }),
    [f.q, f.department, f.branchId, f.status, includeInactive],
  );
  // عدّاد الفلاتر المفعّلة (بلا حقل البحث — اتفاقية ListToolbar) لزرّ «مسح الفلاتر».
  const activeFilterCount = [f.department, f.branchId, f.status, includeInactive ? "1" : ""].filter(Boolean).length;
  useEffect(() => { setPage(0); }, [f.department, f.branchId, f.status, f.includeInactive]);
  const input = useMemo(
    () => ({ ...filterInput, limit, offset: page * limit }),
    [filterInput, page],
  );
  const list = trpc.employees.list.useQuery(input, { enabled: can("employees.list") });

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));
  // Codex P2 على PR #751 (نفس الفخّ هنا): تخفيضٌ في نتائج القائمة (تعطيلٌ يخرج صفوفاً، بحثٌ
  // يُقلّصها) دون تصفير `page` كان يُنتج «251–100 من 100» ويُظهر «مسح الفلاتر» مع `total > 0`.
  // نُصحّح إلى آخر صفحةٍ صالحة لا 0 (يحفظ نيّة كون المستخدم في نهاية القائمة). داخل useEffect
  // لأنّ `page` هنا `useState` (لا URL) — إعادة الضبط في التقديم (render) تُطلق تحذير React.
  useEffect(() => {
    if (list.data && page >= pages) setPage(Math.max(0, pages - 1));
  }, [list.data, page, pages]);
  const displayPage = Math.min(page, Math.max(0, pages - 1));
  /**
   * أعمدة الموظفين.
   * ⚠️ «الموظف» هنا **موضوع** السجلّ لا فاعلَه — فلا يُسمّى «نفّذها»
   *    (راجع حارس check:row-attribution).
   * نقرُ الصفّ يفتح الملفّ؛ وخليّةُ الهاتف توقف الانتشار كي يعمل زرّ النسخ.
   */
  const employeeColumns = useMemo<ColumnDef<Row, unknown>[]>(() => [
    {
      id: "employee", header: "الموظف",
      accessorFn: (e) => e.fullName,
      cell: ({ row }) => {
        const e = row.original;
        return (
          <div className="flex items-center gap-2">
            <EmpAvatar name={e.fullName} color={e.colorTag} photoUrl={e.photoUrl} sizePx={32} />
            <div>
              <div className="flex items-center gap-1.5 font-medium">
                {e.fullName}
                {/* بلا ربطٍ بجهاز الحضور لا تصل بصماته لسجل الحضور أصلاً — يُكتشف يوم الراتب بصفر ساعات. */}
                {e.employmentStatus === "active" && !e.deviceLinked && !e.attendanceExempt && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-normal text-[var(--sem-warn)]"
                    title="لم يُربط برقم على جهاز الحضور — بصماته لن تُحتسب في الحضور ولا في الراتب"
                  >
                    <Fingerprint aria-hidden className="size-3" />
                    غير مربوط
                  </span>
                )}
              </div>
              {e.position && <div className="text-xs text-muted-foreground">{e.position}</div>}
            </div>
          </div>
        );
      },
      meta: { kind: "text", wrap: true },
    },
    { id: "department", header: "القسم", accessorFn: (e) => e.department ?? "—", meta: { kind: "text" } },
    { id: "branchName", header: "الفرع", accessorFn: (e) => e.branchName ?? "—", meta: { kind: "text" } },
    { id: "payType", header: "نوع الأجر", accessorFn: (e) => payTypeLabel(e.payType), meta: { kind: "text" } },
    {
      id: "phone", header: "الهاتف",
      accessorFn: (e) => e.phone ?? "",
      cell: ({ row }) => (
        <span onClick={(ev) => ev.stopPropagation()}>
          <CopyInline value={row.original.phone} />
        </span>
      ),
      meta: { kind: "phone" },
    },
    {
      id: "employmentStatus", header: "الحالة",
      accessorFn: (e) => e.employmentStatus,
      cell: ({ row }) => <EmploymentStatusBadge status={row.original.employmentStatus} />,
      meta: { kind: "status" },
    },
  ], []);

  return (
    <div className="space-y-2.5">
      <Card>
        <CardHeader className="px-3.5 py-2.5">
          <ListToolbar
            title="الموظفون"
            pageTitle
            count={total}
            loading={list.isLoading}
            printDisabled={rows.length === 0}
            onPrint={() => {
              printReportDoc({
                title: "دليل الموظفين",
                orientation: "landscape",
                headerExtra: [
                  ...(f.department ? [{ label: "القسم", value: f.department }] : []),
                  ...(f.status ? [{ label: "الحالة", value: employmentStatusLabel(f.status) }] : []),
                  ...(f.q.trim() ? [{ label: "بحث", value: f.q.trim() }] : []),
                ],
                columns: [
                  { key: "fullName", label: "الاسم الكامل" },
                  { key: "position", label: "المسمى الوظيفي" },
                  { key: "department", label: "القسم" },
                  { key: "branch", label: "الفرع" },
                  { key: "phone", label: "الهاتف", align: "center" },
                  { key: "status", label: "الحالة", align: "center" },
                ],
                rows: rows.map((r) => ({
                  fullName: r.fullName || fullEmployeeName(r),
                  position: r.position ?? "—",
                  department: r.department ?? "—",
                  branch: r.branchName ?? "—",
                  phone: r.phone ?? "—",
                  status: employmentStatusLabel(r.employmentStatus),
                })),
                summary: [{ label: "عدد الموظفين المعروضين", value: `${rows.length} موظف`, large: true, bold: true, currency: false }],
              });
            }}
            search={{
              value: f.q,
              onChange: (v) => { setF({ q: v }); setPage(0); },
              placeholder: "بحث (اسم/هاتف/هوية/مسمى)",
              // ٢٤/٨ (Codex P2 على PR #760): لا `autoFocus` — الصفحةُ تبويبٌ داخل HrHub.
            }}
            activeFilterCount={activeFilterCount}
            onResetFilters={resetF}
            filters={
              <>
                {/* FilterField يُظهر التسمية بصرياً — aria-label وحده لا يُرى (نمط PR #559/#566). */}
                <FilterField label="القسم">
                  <AppSelect className="h-9" value={f.department} onValueChange={(next) => { setF({ department: next }); }} aria-label="القسم">
                    <option value="">كل الأقسام</option>
                    {HR_DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
                  </AppSelect>
                </FilterField>
                <FilterField label="الفرع">
                  <AppSelect className="h-9" value={f.branchId} onValueChange={(next) => { setF({ branchId: next }); }} aria-label="الفرع">
                    <option value="">كل الفروع</option>
                    {(opts.data?.branches ?? []).map((b) => <option key={b.id} value={String(b.id)}>{b.name}</option>)}
                  </AppSelect>
                </FilterField>
                <FilterField label="الحالة">
                  <AppSelect className="h-9" value={f.status} onValueChange={(next) => setStatus(next)} aria-label="الحالة">
                    <option value="">كل الحالات</option>
                    {EMPLOYMENT_STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </AppSelect>
                </FilterField>
                <label className="flex items-center gap-2 h-8 text-sm self-end">
                  <input type="checkbox" className="size-4" checked={includeInactive} onChange={(e) => setF({ includeInactive: e.target.checked ? "1" : "" })} />
                  <span className="text-muted-foreground">يشمل المعطّلين</span>
                </label>
              </>
            }
            exportSpec={{
              filename: "الموظفون",
              rows,
              fetchAll: () =>
                fetchAllPaged<Row>(
                  (offset, limit) =>
                    utils.employees.list
                      .fetch({ ...filterInput, limit, offset })
                      .then((r) => ({ rows: r.rows as Row[], total: r.total })),
                  { pageSize: 200 },
                ),
              columns: [
                { key: "fullName", header: "الاسم", map: (r) => r.fullName || fullEmployeeName(r) },
                { key: "position", header: "المسمى الوظيفي", map: (r) => r.position ?? "" },
                { key: "department", header: "القسم", map: (r) => r.department ?? "" },
                { key: "branchName", header: "الفرع", map: (r) => r.branchName ?? "" },
                { key: "payType", header: "نوع الأجر", map: (r) => payTypeLabel(r.payType) },
                { key: "phone", header: "الهاتف", map: (r) => r.phone ?? "" },
                { key: "hireDate", header: "تاريخ المباشرة", map: (r) => (r.hireDate ? String(r.hireDate) : "") },
                { key: "employmentStatus", header: "الحالة", map: (r) => employmentStatusLabel(r.employmentStatus) },
                { key: "deviceLinked", header: "مربوط بجهاز الحضور", map: (r) => (r.attendanceExempt ? "معفى" : r.deviceLinked ? "نعم" : "لا") },
              ],
            }}
            add={canCreate ? { href: "/hr/employees/new", label: "موظف جديد" } : undefined}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            columns={employeeColumns}
            data={rows}
            loading={list.isLoading}
            error={list.error}
            onRetry={() => void list.refetch()}
            searchable={false}
            /* البحث والفلاتر في ListToolbar (تُغذّي الاستعلام) — بلا هذا لا يرى الجدول أنّ
               الفلترة نشطة فيُعلن «لا موظفين بعد» ويدعو لإضافة أوّل موظّف والموظّفون موجودون. */
            externalFiltersActive={activeFilterCount > 0 || f.q.trim() !== ""}
            getRowClassName={(e) => (e.isActive ? undefined : "opacity-60")}
            /* نقرُ الصفّ يفتح ملفّ الموظّف — كان السلوكَ القائم قبل التحويل. */
            onRowClick={(e) => navigate(`/hr/employees/${e.id}`)}
            /* ترقيمٌ خادميّ ⇒ يُعطَّل الفرز فلا يرتّب صفحةً واحدة ويبدو شاملاً. */
            serverPagination={{ page: displayPage, onPageChange: setPage, pageSize: limit, total }}
            emptyState={canCreate
              ? "لا موظفين بعد. أضف أوّل موظف بزرّ «موظف جديد» أعلاه."
              : "لا موظفين بعد."}
            emptyFilteredState={(
              <div className="space-y-2">
                <div>لا موظفين مطابقين للفلاتر الحالية.</div>
                <Button variant="outline" size="sm" onClick={() => { resetF(); setPage(0); }}>
                  {FILTER_LABELS.reset}
                </Button>
              </div>
            )}
          />
        </CardContent>
      </Card>

    </div>
  );
}
