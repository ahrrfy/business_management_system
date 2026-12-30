import { EntityPicker } from "@/components/invoice/EntityPicker";
import { ATTRIBUTION_LABELS } from "@shared/uiContracts";
import { DataTable } from "@/components/data-table/DataTable";
import { ActorCell } from "@/components/data-table/ActorCell";
import type { ColumnDef } from "@tanstack/react-table";
import { FilterField, ListToolbar, RowActions } from "@/components/list";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { AlertTriangle } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { fmtBaghdadDate, fmtDate } from "@/lib/date";
import { D, fmt } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { notify } from "@/lib/notify";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { buildOperationalContactMessage } from "@/lib/whatsapp";
import { useMemo } from "react";
import { Link } from "wouter";

// حسم النوع صراحةً: returns.list يُعيد {rows,total} ⇒ صفّ الجدول/التصدير = عنصر rows.
type Row = RouterOutputs["returns"]["list"]["rows"][number];

/* ═══════════ سجلّ مرتجعات البيع ═══════════
   يستهلك returns.list (managerProcedure): قيود RETURN ذات فاتورة بلا مورد.
   فلاتر عميل/فرع/فترة + ترقيم خادمي (limit/offset) + تصدير Excel + زر إنشاء.
═══════════════════════════════════════════ */

const PAGE = 50;

const selectCls =
  "h-8 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export default function SalesReturns({ embedded = false }: { embedded?: boolean } = {}) {
  const canReadPerformers = useOperationPermission("returns.performers").allowed;
  const canReadSalesControl = useOperationPermission("salesControl.list").allowed;
  const canSearchCustomers = useOperationPermission("customers.search").allowed;
  // فلاتر في querystring — تعيش مع فتح تفاصيل الفاتورة والرجوع، ويمكن مشاركتها رابطاً.
  // كل القيم نصوص؛ ""=افتراضي يُحذف من الـURL. Numeric filters تُحوَّل عند الاستخدام.
  const [filters, setFilters, resetFilters] = useUrlFilters({
    customerId: "", branchId: "", createdBy: "", dateFrom: "", dateTo: "", q: "", page: "0",
  });
  // تصحيح قيم URL (Codex P2): querystring يمكن أن يحمل قيماً باطلة (مشاركة/تعديل يدوي) ⇒
  // returns.list.useQuery يفشل بـZod (positive int expected) على قيمة غير رقمية.
  // fall-back للـ"" (كل العملاء/الفروع) بدل قيمة تُفشِل الاستعلام كاملاً.
  const toPosInt = (s: string): number | "" => {
    if (s === "") return "";
    const n = Number(s);
    return Number.isFinite(n) && n > 0 && Number.isInteger(n) ? n : "";
  };
  const YMD = /^\d{4}-\d{2}-\d{2}$/;
  const toYmd = (s: string) => (YMD.test(s) ? s : "");
  const customerId = toPosInt(filters.customerId);
  const branchId = toPosInt(filters.branchId);
  const createdBy = toPosInt(filters.createdBy);
  const dateFrom = toYmd(filters.dateFrom);
  const dateTo = toYmd(filters.dateTo);
  const q = filters.q;
  // بحث خادمي برقم الفاتورة (ممهَّل — لا طلب لكل حرف).
  const dq = useDebouncedValue(q, 250);
  const pageNum = Number(filters.page);
  const page = Number.isFinite(pageNum) && pageNum >= 0 ? Math.floor(pageNum) : 0;
  const setCustomerId = (v: number | "") => setFilters({ customerId: v === "" ? "" : String(v), page: "0" });
  const setBranchId = (v: number | "") => setFilters({ branchId: v === "" ? "" : String(v), page: "0" });
  const setCreatedBy = (v: number | "") => setFilters({ createdBy: v === "" ? "" : String(v), page: "0" });
  const setDateFrom = (v: string) => setFilters({ dateFrom: v, page: "0" });
  const setDateTo = (v: string) => setFilters({ dateTo: v, page: "0" });
  const setQ = (v: string) => setFilters({ q: v, page: "0" });
  const setPage = (updater: number | ((p: number) => number)) =>
    setFilters({ page: String(typeof updater === "function" ? updater(page) : updater) });

  const utils = trpc.useUtils();
  const branches = trpc.branches.list.useQuery();
  // منفّذو المرتجعات ضمن الفرع المُختار حالياً — يغذّي فلتر «منفّذ المرتجع» (لا دليل مستخدمين كامل).
  const performers = trpc.returns.performers.useQuery(
    { branchId: branchId ? Number(branchId) : undefined },
    { enabled: canReadPerformers },
  );
  // مدخلات الفلترة بلا limit/offset — مشتركة بين الاستعلام الصفحي وتصدير الكل.
  const filterInput = {
    customerId: customerId ? Number(customerId) : undefined,
    branchId: branchId ? Number(branchId) : undefined,
    from: dateFrom || undefined,
    to: dateTo || undefined,
    q: dq.trim() || undefined,
    createdBy: createdBy ? Number(createdBy) : undefined,
  };
  const list = trpc.returns.list.useQuery({
    ...filterInput,
    limit: PAGE,
    offset: page * PAGE,
  });
  /**
   * ⭐ الطلبات المعلّقة تُعلَن هنا (تدقيق ١/٩/٢٦ — بلاغ «المرتجع وهميّ ولا أثر له»).
   *
   * هذا السجلّ يقرأ قيود `RETURN` **المنفَّذة** وحدها، فكان يقول «لا مرتجعات بيع بعد» بينما
   * عشرةُ طلباتٍ معلّقة لم تُنفَّذ — وهي الشاشة التي يفتحها الموظّف ليتأكّد. فيستنتج أنّ
   * النظام ابتلع مرتجعه، فيكرّر الفعل الماديّ (نقدٌ من الدرج وبضاعةٌ على الرفّ) ثانيةً.
   */
  const pendingControls = trpc.salesControl.list.useQuery(
    { status: "PENDING" },
    { enabled: canReadSalesControl, refetchInterval: false, retry: false },
  );
  const pendingReturns = canReadSalesControl
    ? (pendingControls.data ?? []).filter((r) => r.requestType === "SALES_RETURN")
    : [];

  const branchName = useMemo(() => {
    const m = new Map((branches.data ?? []).map((b) => [Number(b.id), b.name]));
    return (id: number | null | undefined) => (id != null ? m.get(Number(id)) ?? `#${id}` : "—");
  }, [branches.data]);

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;

  // amount مخزَّن سالباً (اتفاقية RETURN) ⇒ القيمة المُرتجَعة = القيمة المطلقة، عبر decimal.js (لا parseFloat).
  const returned = (amount: string) => D(amount).neg().toFixed(2);
  // notes قد يكون مفتاح idempotency تقنيّاً (saleReturn:... / sale.return:...) لا ملاحظة مستخدم ⇒ يُخفى.
  const noteText = (n: string | null | undefined) =>
    n && !n.startsWith("saleReturn:") && !n.startsWith("sale.return:") ? n : "—";

  // اتساق مع بقية ListToolbar: عدّ الفلاتر النشطة (باستثناء q — يظهر في مربع البحث).
  // resetFilters و setPage=0 يتكفّل بهما useUrlFilters + setters الجديدة أعلاه.
  const activeFilterCount = [filters.customerId, filters.branchId, filters.createdBy, filters.dateFrom, filters.dateTo].filter(Boolean).length;

  const from = total === 0 ? 0 : page * PAGE + 1;
  const to = Math.min((page + 1) * PAGE, total);
  /**
   * أعمدة مرتجعات البيع — منقولة حرفياً من صفوف JSX. «منفّذ المرتجع» صار يقرأ تسميته
   * من عقد الإسناد ({ATTRIBUTION_LABELS.performedBy}) فلا تنفرد الشاشة بصياغتها.
   */
  const returnColumns = useMemo<ColumnDef<Row, unknown>[]>(() => [
    { id: "id", header: "رقم القيد", accessorFn: (r) => r.id, meta: { kind: "number", width: "id" } },
    {
      id: "entryDate", header: "التاريخ",
      // entryDate حقل تاريخ بلا وقت ⇒ نعرض التاريخ فقط (لا timeStyle مُختلَق).
      accessorFn: (r) => (r.entryDate ? String(r.entryDate) : ""),
      cell: ({ row }) => fmtDate(row.original.entryDate),
      meta: { kind: "date" },
    },
    { id: "invoiceNumber", header: "رقم الفاتورة", accessorFn: (r) => r.invoiceNumber ?? "—", meta: { kind: "code" } },
    // customerName فارغ = بيع نقدي بلا عميل مسجَّل.
    { id: "customerName", header: "العميل", accessorFn: (r) => r.customerName ?? "—", meta: { kind: "text", wrap: true } },
    { id: "branch", header: "الفرع", accessorFn: (r) => branchName(r.branchId), meta: { kind: "text" } },
    {
      id: "performedBy", header: ATTRIBUTION_LABELS.performedBy,
      accessorFn: (r) => r.performedByName ?? "غير موثّق",
      cell: ({ row }) => <ActorCell actor={{ name: row.original.performedByName }} />,
      meta: { kind: "actor" },
    },
    {
      id: "amount", header: "القيمة المرتجعة",
      accessorFn: (r) => Number(returned(r.amount)),
      cell: ({ row }) => fmt(returned(row.original.amount)),
      meta: { kind: "money" },
    },
    {
      id: "notes", header: "ملاحظات",
      accessorFn: (r) => noteText(r.notes),
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{noteText(row.original.notes)}</span>,
      meta: { kind: "text", wrap: true },
    },
    {
      id: "actions", header: "إجراء",
      cell: ({ row }) => {
        const r = row.original;
        return (
          <RowActions
            mode="auto"
            contact={r.customerName ? {
              phone: r.customerPhone,
              label: `واتساب ${r.customerName}`,
              message: buildOperationalContactMessage({
                entityLabel: "مرتجع بيع",
                reference: String(r.id),
                partyName: r.customerName,
                title: `قيمة المرتجع: ${fmt(returned(r.amount))} د.ع`,
                dueAt: r.entryDate,
                nextAction: "نؤكد لكم تسجيل المرتجع وتسوية الفاتورة المرتبطة.",
              }),
              gate: { module: "sales", level: "READ" },
            } : undefined}
            actions={[
              {
                key: "print-credit-note",
                kind: "print",
                label: "إشعار دائن A4",
                gate: { module: "sales", level: "READ" },
                onSelect: () => {
                  const val = returned(r.amount);
                  printReportDoc({
                    title: "إشعار دائن — مرتجع مبيعات",
                    docNum: `CRN-${r.id}`,
                    docDate: r.entryDate ? fmtBaghdadDate(r.entryDate) : undefined,
                    meta: [
                      {
                        title: "بيانات المرتجع والعميل",
                        variant: "green",
                        fields: [
                          { label: "العميل", value: r.customerName ?? "زبون نقدي" },
                          ...(r.customerPhone ? [{ label: "الهاتف", value: r.customerPhone }] : []),
                          { label: "الفرع", value: branchName(r.branchId) },
                        ],
                      },
                      {
                        title: "المرجع والتوثيق",
                        variant: "gray",
                        fields: [
                          { label: "الفاتورة الأصلية", value: r.invoiceNumber ?? "—" },
                          { label: ATTRIBUTION_LABELS.performedBy, value: r.performedByName ?? "غير موثّق" },
                          { label: "التاريخ", value: fmtBaghdadDate(r.entryDate) },
                        ],
                      },
                    ],
                    columns: [
                      { key: "desc", label: "البيان" },
                      { key: "ref", label: "مرجع الفاتورة", align: "center" },
                      { key: "amount", label: "القيمة المرتجعة (د.ع)", align: "left" },
                    ],
                    rows: [
                      {
                        desc: noteText(r.notes) === "—" ? "مرتجع مبيعات معتمد" : noteText(r.notes),
                        ref: r.invoiceNumber ?? "—",
                        amount: fmt(val),
                      },
                    ],
                    summary: [{ label: "إجمالي الإشعار الدائن", value: `${fmt(val)} د.ع`, large: true, bold: true }],
                    tafqit: formatArabicMoneyWords(val),
                    signatures: [
                      { label: "منفّذ المرتجع", name: r.performedByName ?? undefined },
                      { label: "توقيع العميل / المستلم" },
                    ],
                  });
                },
              },
              {
                key: "invoice", kind: "view", label: "عرض الفاتورة الأصلية",
                href: `/invoices/${r.invoiceId}`, hidden: !r.invoiceId,
                gate: { module: "sales", level: "READ" },
              },
            ]}
          />
        );
      },
      meta: { kind: "actions", stickyActions: true },
    },
  ], [branchName]);

  return (
    <div className="space-y-4">
      {pendingReturns.length > 0 && (
        <Card className="border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)]/30">
          <CardContent className="flex flex-wrap items-center gap-2 p-3 text-sm">
            <AlertTriangle aria-hidden className="size-4 shrink-0 text-[var(--sem-warn)]" />
            <span className="font-bold text-[var(--sem-warn)]">
              {pendingReturns.length} طلب مرتجع معلّق لم يُنفَّذ بعد
            </span>
            <span className="text-muted-foreground">
              — بانتظار اعتماد مستقل قبل تحديث المخزون والمالية.
            </span>
            <Link href="/invoices?tab=controls">
              <Button variant="outline" size="sm">افتح طلبات العمليات</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <ListToolbar
            title="سجلّ مرتجعات البيع"
            pageTitle={!embedded}
            count={total}
            loading={list.isLoading}
            search={{
              value: q,
              onChange: setQ,
              placeholder: "بحث برقم الفاتورة",
              barcode: true,
            }}
            activeFilterCount={activeFilterCount}
            onResetFilters={resetFilters}
            printDisabled={total === 0}
            onPrint={async () => {
              if (!reservePrintWindow()) {
                notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة وأعد المحاولة.");
                return;
              }
              try {
                const all = await fetchAllPaged<Row>(
                  (offset, limit) =>
                    utils.returns.list
                      .fetch({ ...filterInput, limit, offset })
                      .then((r) => ({ rows: (r.rows ?? []) as Row[], total: r.total })),
                  { pageSize: 200 },
                );
                const sum = all.reduce((acc, r) => acc.plus(returned(r.amount)), D(0));
                const ok = printReportDoc({
                  title: "سجلّ مرتجعات البيع",
                  orientation: "landscape",
                  headerExtra: [
                    ...(dateFrom || dateTo ? [{ label: "الفترة", value: `${dateFrom || "البداية"} — ${dateTo || "اليوم"}` }] : []),
                    ...(branchId ? [{ label: "الفرع", value: branchName(branchId) }] : []),
                    ...(q.trim() ? [{ label: "بحث", value: q.trim() }] : []),
                  ],
                  columns: [
                    { key: "date", label: "التاريخ" },
                    { key: "invoiceNumber", label: "رقم الفاتورة" },
                    { key: "customer", label: "العميل" },
                    { key: "branch", label: "الفرع" },
                    { key: "performedBy", label: ATTRIBUTION_LABELS.performedBy },
                    { key: "amount", label: "القيمة المرتجعة", align: "left" },
                    { key: "notes", label: "ملاحظات" },
                  ],
                  rows: all.map((r) => ({
                    date: fmtBaghdadDate(r.entryDate),
                    invoiceNumber: r.invoiceNumber ?? "—",
                    customer: r.customerName ?? "—",
                    branch: branchName(r.branchId),
                    performedBy: r.performedByName ?? "غير موثّق",
                    amount: fmt(returned(r.amount)),
                    notes: noteText(r.notes),
                  })),
                  summary: [
                    { label: "عدد المرتجعات", value: `${all.length} مرتجع`, currency: false },
                    { label: "إجمالي قيمة المرتجعات", value: `${fmt(sum.toFixed(2))} د.ع`, large: true, bold: true },
                  ],
                });
                if (!ok) releaseReservedPrintWindow();
              } catch (e) {
                releaseReservedPrintWindow();
                notify.err(e);
              }
            }}
            filters={
              <>
                {/* FilterField يُظهر التسمية دائماً — placeholder/title وحدهما يختفيان عند الاختيار
                    فيضيع معنى الحقل (نمط PR #559). */}
                {canSearchCustomers && (
                  <FilterField label="العميل" className="min-w-[200px]">
                    {/* بحث خادميّ بدل قائمة مقصوصة عند ٥٠٠ (العميل ٥٠١ كان غير قابل للاختيار). */}
                    <EntityPicker
                      type="SALE_RETURN"
                      selectedId={customerId === "" ? null : Number(customerId)}
                      onSelect={(id) => setCustomerId(id ?? "")}
                      placeholder="— كل العملاء —"
                      clearLabel="عرض كل العملاء"
                    />
                  </FilterField>
                )}
                <FilterField label="الفرع">
                  <AppSelect
                    className="h-9"
                    value={String(branchId)}
                    onValueChange={(value) => setBranchId(value ? Number(value) : "")}
                  >
                    <option value="">— كل الفروع —</option>
                    {(branches.data ?? []).map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                {canReadPerformers && (
                  <FilterField label="منفّذ المرتجع">
                    <AppSelect
                      size="sm"
                      className="h-8 w-44"
                      value={createdBy === "" ? "ALL" : String(createdBy)}
                      onValueChange={(v) => setCreatedBy(v === "ALL" ? "" : Number(v))}
                    >
                      <option value="ALL">— كل المنفّذين —</option>
                      {(performers.data ?? []).map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </AppSelect>
                  </FilterField>
                )}
                <FilterField label="من تاريخ">
                  <Input type="date" dir="ltr" className="h-8 w-36" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                </FilterField>
                <FilterField label="إلى تاريخ">
                  <Input type="date" dir="ltr" className="h-8 w-36" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                </FilterField>
              </>
            }
            exportSpec={{
              filename: "مرتجعات-البيع",
              rows,
              // تصدير كل النتائج المطابقة للفلاتر الحالية (لا الصفحة وحدها) — ترقيم خادمي offset حتى تنضب.
              fetchAll: () =>
                fetchAllPaged<Row>(
                  (offset, limit) =>
                    utils.returns.list
                      .fetch({ ...filterInput, limit, offset })
                      .then((r) => ({ rows: (r.rows ?? []) as Row[], total: r.total })),
                  { pageSize: 200 }
                ),
              columns: [
                { key: "entryDate", header: "التاريخ" },
                { key: "invoiceNumber", header: "رقم الفاتورة", map: (r) => r.invoiceNumber ?? "" },
                { key: "customer", header: "العميل", map: (r) => r.customerName ?? "—" },
                { key: "branch", header: "الفرع", map: (r) => branchName(r.branchId) },
                { key: "performedByName", header: "منفّذ المرتجع", map: (r) => r.performedByName ?? "غير موثّق" },
                { key: "returned", header: "القيمة المرتجعة", map: (r) => Number(returned(r.amount)) },
              ],
            }}
            add={{ href: "/returns?tab=sales", label: "مرتجع بيع جديد" }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            columns={returnColumns}
            data={rows}
            loading={list.isLoading}
            searchable={false}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            emptyText={total === 0 && !customerId && !branchId && !createdBy && !dateFrom && !dateTo && !q.trim()
              ? "لا مرتجعات بيع بعد."
              : "لا مرتجعات مطابقة. غيّر الفلتر."}
            /*
             * ترقيمٌ خادميّ (limit/offset) ⇒ يُعلَن لـDataTable.
             * بدونه يظنّ الصفحةَ الحاضرة كاملَ البيانات فيُفعّل فرزاً يرتّب صفحةً واحدة
             * فقط، فتُنتج الصفحةُ التالية شريحةً مفروزةً مستقلّة (مراجعة Codex، P2).
             */
            serverPagination={{
              page,
              onPageChange: setPage,
              pageSize: PAGE,
              total,
            }}
          />
        </CardContent>
      </Card>

      {/* الترقيم يُصيّره DataTable عبر serverPagination — شريطٌ واحد لا اثنان. */}
    </div>
  );
}
