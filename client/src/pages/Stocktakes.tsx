import { STOCKTAKE_SCOPE_LABEL as SCOPE_TYPE_LABEL } from "@shared/inventoryTerms";
import { hasOperationPolicy, canViewOperationData } from "@shared/operationPermissions";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
/**
 * Stocktakes — قائمة جلسات الجرد والتسوية (/stocktakes).
 *
 * شريحة «الجرد والتسوية» (W3) — مرجع التصميم: jrd-sessions.jsx من حزمة التسليم.
 * تعرض: مؤشرات الدورة، شريط الخطوات، جدول الجلسات مع فلاتر الحالة/الفرع،
 * بطاقة الجرد الدوري المقترح (ABC)، مؤشر دقة المخزون IRA (مدير+)،
 * بطاقة انحرافات التدقيق المالي (مدير النظام)، وجدول الصلاحيات الإداري.
 *
 * الصلاحيات (تجميل واجهة فقط — الخادم يحجب فعلياً):
 *   - إنشاء جلسة: admin/manager/warehouse (warehouseProcedure).
 *   - المراجعة/التقرير/IRA: admin/manager (managerProcedure).
 *   - فحص التوافق المالي reconcile: admin فقط (adminProcedure) — لغيره إحالة نصية.
 */
import { Button } from "@/components/ui/button";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { fmtBaghdadDate } from "@/lib/date";
import { AppSelect } from "@/components/ui/AppSelect";
import { FilterField } from "@/components/list";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { ListToolbar, RowActions } from "@/components/list";
import { SplitCandidatesPanel } from "@/components/stocktake/SplitCandidatesPanel";
import { AlternativeStockReportPanel } from "@/components/stocktake/AlternativeStockBreakdown";
import { StocktakeDetailDrawer } from "@/components/stocktake/StocktakeDetailDrawer";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { fmt, fmtInt, formatQuantity } from "@/lib/money";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { Check, AlertTriangle } from "lucide-react";
import { selectClsSm } from "@/lib/ui/formStyles";
import { variantDescriptor } from "@shared/variantDisplay";

/* ───────────────────────── ثوابت العرض ───────────────────────── */

type StStatus = "COUNTING" | "REVIEW" | "APPROVED" | "CANCELLED";
type StScope = "FULL" | "MOVING" | "CATEGORY" | "MANUAL";

const STATUS_BADGE: Record<StStatus, { label: string; cls: string }> = {
  COUNTING: { label: "قيد العدّ", cls: "badge-status-pending" },
  REVIEW: { label: "قيد المراجعة", cls: "badge-stock-low" },
  APPROVED: { label: "معتمدة ومُسوّاة", cls: "badge-status-active" },
  CANCELLED: { label: "ملغاة", cls: "badge-stock-out" },
};




/* مقارنة زمنية فقط (للترتيب/اختيار الأحدث) — التنسيق عبر @/lib/date. */
const toDate = (v: string | Date | null | undefined): Date | null =>
  v == null ? null : v instanceof Date ? v : new Date(v);

/* ─────────────── أشكال مخرجات العقد (stocktake-contract §٣) ─────────────── */

interface SessionRow {
  id: number;
  code: string;
  name: string;
  branchId: number;
  branchName: string;
  scopeType: StScope;
  scopeLabel: string;
  sessionType?: "NORMAL" | "OPENING";
  status: StStatus;
  itemCount: number;
  countedCount: number;
  createdAt: string | Date;
  createdByName: string;
  submittedAt: string | Date | null;
  approvedAt: string | Date | null;
}

interface CycleRow {
  variantId: number;
  productName: string;
  variantName: string | null;
  sku: string;
  abc: "A" | "B" | "C";
  freqDays: number;
  freqLabel: string;
  lastCountedAt: string | Date | null;
  daysOver: number | null;
  /** القيمة السنوية — يعيدها الخادم للمدير+ فقط. */
  annualValue?: string;
}

interface IraData {
  // ira = null لشهرٍ بلا جلسة معتمدة (الحالة الطبيعية قبل أول جرد) — الخادم يعيدها null صراحةً.
  branches: Array<{ branchId: number; name: string; months: Array<{ ym: string; ira: number | null }> }>;
  workers: Array<{ name: string; accuracy: number; counts: number }>;
}

/** يطبّع مخرجاً قد يكون مصفوفة أو {rows} — تسامح حدودي أثناء التكامل المتوازي. */
function asArray<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (v && typeof v === "object" && Array.isArray((v as { rows?: unknown }).rows)) {
    return (v as { rows: T[] }).rows;
  }
  return [];
}

/**
 * يبني رابط «/stocktakes/new» مع تمرير قائمة المنتجات المختارة.
 * لقوائم كبيرة (>200) يُخزَّن المصفوف في sessionStorage بمفتاح فريد ويُمرَّر prefillKey
 * بدل سلسلة معرّفات عملاقة في الـURL (تتجاوز حدود طول العنوان على آلاف المنتجات).
 */
function buildNewSessionUrl(ids: number[], name: string): string {
  const nameParam = `&name=${encodeURIComponent(name)}`;
  if (ids.length > 200) {
    try {
      const key = `stk_prefill_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      sessionStorage.setItem(key, JSON.stringify(ids));
      return `/stocktakes/new?prefillKey=${encodeURIComponent(key)}${nameParam}`;
    } catch {
      /* تعذّر التخزين — نسقط إلى تمرير القائمة في الـURL */
    }
  }
  return `/stocktakes/new?variants=${ids.join(",")}${nameParam}`;
}

function StatusBadge({ status }: { status: StStatus }) {
  const s = STATUS_BADGE[status] ?? STATUS_BADGE.COUNTING;
  return (
    <span className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ${s.cls}`}>
      {s.label}
    </span>
  );
}

/* ─────────── مصفوفة الصلاحيات الإدارية (مرجع ثابت — مطبَّقة في الخادم) ─────────── */

type PermissionMatrixRow = { action: string; admin: boolean; manager: boolean; warehouse: boolean; counter: boolean };

const PERMISSION_MATRIX: PermissionMatrixRow[] = [
  { action: "إنشاء جلسة وتوليد روابط العدّ", admin: true, manager: true, warehouse: true, counter: false },
  { action: "العدّ وإدخال الكميات", admin: true, manager: true, warehouse: true, counter: true },
  { action: "رؤية الرصيد الدفتري أثناء العدّ", admin: true, manager: true, warehouse: false, counter: false },
  { action: "طلب إعادة عدّ ثانٍ", admin: true, manager: true, warehouse: true, counter: false },
  { action: "تعديل حدود الاعتماد المباشر", admin: true, manager: true, warehouse: false, counter: false },
  { action: "رؤية قيمة الفروقات بالتكلفة", admin: true, manager: true, warehouse: false, counter: false },
  { action: "اعتماد التسوية النهائية", admin: true, manager: true, warehouse: false, counter: false },
  { action: "إلغاء جلسة جارية", admin: true, manager: true, warehouse: false, counter: false },
];

/** عمود «هل يملك هذا الدور الإجراء؟» — نعم/لا نصّاً للنسخ، وعلامةٌ مرئية في الخليّة. */
function roleAllowedColumn(id: keyof Omit<PermissionMatrixRow, "action">, header: string): ColumnDef<PermissionMatrixRow, unknown> {
  return {
    id,
    header,
    accessorFn: (r) => (r[id] ? "نعم" : "لا"),
    enableSorting: false,
    meta: { align: "center", width: "status" },
    cell: ({ row }) =>
      row.original[id] ? <Check aria-hidden className="mx-auto size-4 text-[var(--status-active)]" /> : <span className="text-border">—</span>,
  };
}

const permissionMatrixColumns: ColumnDef<PermissionMatrixRow, unknown>[] = [
  // مصفوفةٌ مرجعية ترتيبُها يتبع تسلسل العمل — لا تكتسب فرزاً لم يكن لها (كبقية أعمدتها).
  { id: "action", header: "الإجراء", accessorFn: (r) => r.action, enableSorting: false, meta: { width: "wide", wrap: true }, cell: ({ row }) => row.original.action },
  roleAllowedColumn("admin", "مدير النظام"),
  roleAllowedColumn("manager", "مدير فرع"),
  roleAllowedColumn("warehouse", "أمين مخزن"),
  roleAllowedColumn("counter", "عامل جرد (رابط خارجي)"),
];

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "blue" | "amber" }) {
  const toneCls = tone === "blue" ? "text-[var(--status-pending)]" : tone === "amber" ? "text-[var(--stock-low)]" : "";
  return (
    <Card>
      <CardContent className="p-2.5">
        <p className="text-2xs text-muted-foreground">{label}</p>
        <p className={`mt-0.5 text-lg font-bold tabular-nums ${toneCls}`}>{value}</p>
        {sub ? <p className="mt-0.5 truncate text-2xs text-muted-foreground">{sub}</p> : null}
      </CardContent>
    </Card>
  );
}

/* ───────────────────────── الصفحة ───────────────────────── */

/** نوع صفّ القائمة من مخرجات الإجراء صراحةً (stocktakes.list يُعيد مصفوفة) — يطابق SessionRow. */
type ListRow = RouterOutputs["stocktakes"]["list"][number];

export default function Stocktakes() {
  const [location, navigate] = useLocation();
  const search = useSearch();
  const utils = trpc.useUtils();
  const [status, setStatus] = useState<"" | StStatus>("");
  const [branchId, setBranchId] = useState<number>(0);
  const [page, setPage] = useState(0);
  const [previewSessionId, setPreviewSessionId] = useState<number | null>(null);
  useEffect(() => {
    const focus = Number(new URLSearchParams(search).get("focus"));
    setPreviewSessionId(Number.isSafeInteger(focus) && focus > 0 ? focus : null);
  }, [search]);
  const limit = 50;

  const me = trpc.auth.me.useQuery();
  const canOperation = (path: string) => canLifecycleOperation(me.data, path, true);
  const role = me.data?.role ?? "";
  /** warehouseProcedure = admin + manager + warehouse. */
  const legacyWarehouse = role === "admin" || role === "manager" || role === "warehouse";
  const canCreate = canLifecycleOperation(me.data, "stocktakes.create", legacyWarehouse);
  const canReadList = canLifecycleOperation(me.data, "stocktakes.list", legacyWarehouse);
  const canReadStats = canLifecycleOperation(me.data, "stocktakes.stats", legacyWarehouse);
  const canReadCycle = canLifecycleOperation(me.data, "stocktakes.cycleSuggestions", legacyWarehouse);
  const legacyManager = role === "admin" || role === "manager";
  const canReview = canLifecycleOperation(me.data, "stocktakes.review", legacyManager);
  const canReport = canLifecycleOperation(me.data, "stocktakes.report", legacyManager);
  const canReadIra = canLifecycleOperation(me.data, "stocktakes.ira", legacyManager);
  const canReadQuality = canLifecycleOperation(me.data, "stocktakes.counterQuality", legacyManager);
  const isManagerPlus = legacyManager;
  const isAdmin = role === "admin";

  const branches = trpc.branches.list.useQuery(undefined, { enabled: isAdmin });
  const statsQ = trpc.stocktakes.stats.useQuery(undefined, { enabled: (canReadStats) && canOperation("stocktakes.stats") });
  const statsQData = canOperation("stocktakes.stats") ? statsQ.data : undefined;
  const listQ = trpc.stocktakes.list.useQuery(
    {
      status: status || undefined,
      branchId: branchId || undefined,
      limit,
      offset: page * limit,
    },
    { enabled: canReadList }
  );
  const listQData = canOperation("stocktakes.list") ? listQ.data : undefined;
  const cycleQ = trpc.stocktakes.cycleSuggestions.useQuery(
    { branchId: branchId || undefined },
    { enabled: canReadCycle }
  );
  const cycleQData = canOperation("stocktakes.cycleSuggestions") ? cycleQ.data : undefined;
  const iraQ = trpc.stocktakes.ira.useQuery(undefined, { enabled: (canReadIra) && canOperation("stocktakes.ira") });
  const iraQData = canOperation("stocktakes.ira") ? iraQ.data : undefined;
  const cqQ = trpc.stocktakes.counterQuality.useQuery(undefined, { enabled: (canReadQuality) && canOperation("stocktakes.counterQuality") });
  const cqQData = canOperation("stocktakes.counterQuality") ? cqQ.data : undefined;
  // فحص التوافق المالي — adminProcedure؛ لغير المدير لا نستدعيه (نعرض الإحالة فقط).
  const reconQ = trpc.reports.reconcile.useQuery(undefined, { enabled: isAdmin });

  const rows = useMemo(() => asArray<SessionRow>(listQData), [listQData]);
  const stats = (statsQData ?? {}) as { counting?: number; review?: number };
  const due = useMemo(() => {
    const list = asArray<CycleRow>(cycleQData);
    // الأقدم تأخيراً أولاً؛ «لم يُجرد بعد» (null) في المقدمة — نفس ترتيب النموذج المرجعي.
    return [...list].sort((a, b) => (b.daysOver ?? 9999) - (a.daysOver ?? 9999));
  }, [cycleQData]);

  const lastApproved = useMemo(() => {
    let best: SessionRow | null = null;
    for (const r of rows) {
      if (r.status !== "APPROVED" || !r.approvedAt) continue;
      if (!best || (toDate(r.approvedAt)?.getTime() ?? 0) > (toDate(best.approvedAt)?.getTime() ?? 0)) best = r;
    }
    return best;
  }, [rows]);

  /*
   * أعمدة جلسات الجرد — داخل المكوّن (وقبل الخروج المبكّر للصلاحية) لأنّ زرّ الإجراء ووجهته
   * وبوّابته تتبع دور المستخدم: `isManagerPlus` يقرّر «مراجعة واعتماد» أم «متابعة/عرض».
   */
  const sessionColumns = useMemo<ColumnDef<SessionRow, unknown>[]>(() => [
    {
      id: "code",
      header: "الرقم",
      accessorFn: (s) => s.code,
      meta: { kind: "code", width: "id" },
      cell: ({ row }) => (
        <button
          type="button"
          onClick={() => setPreviewSessionId(row.original.id)}
          className="text-xs font-mono text-primary hover:underline"
        >
          {row.original.code}
        </button>
      ),
    },
    {
      id: "name",
      header: "الجلسة",
      accessorFn: (s) => s.name,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const s = row.original;
        return (
          <div>
            <p>
              <button
                type="button"
                onClick={() => setPreviewSessionId(s.id)}
                className="font-bold hover:underline text-right text-foreground hover:text-primary transition-colors"
              >
                {s.name}
              </button>
              {s.sessionType === "OPENING" && (
                <span className="mr-2 inline-block rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-warn)]">
                  افتتاحي
                </span>
              )}
            </p>
            <p className="text-xs text-muted-foreground">{s.branchName} · أنشأها {s.createdByName}</p>
          </div>
        );
      },
    },
    {
      id: "scope",
      header: "النطاق",
      accessorFn: (s) => SCOPE_TYPE_LABEL[s.scopeType] ?? s.scopeType,
      meta: { wrap: true },
      cell: ({ row }) => {
        const s = row.original;
        return (
          <div>
            <span className="inline-block rounded-md border bg-muted px-2 py-0.5 text-xs font-semibold">
              {SCOPE_TYPE_LABEL[s.scopeType] ?? s.scopeType}
            </span>
            <p className="mt-1 text-xs text-muted-foreground">{s.scopeLabel}</p>
          </div>
        );
      },
    },
    {
      id: "progress",
      header: "تقدم العدّ",
      accessorFn: (s) => `${fmtInt(s.countedCount)}/${fmtInt(s.itemCount)}`,
      enableSorting: false,
      cell: ({ row }) => {
        const s = row.original;
        const pct = Math.round((s.countedCount / Math.max(s.itemCount, 1)) * 100);
        return (
          <div className="flex min-w-[130px] items-center gap-2">
            <Progress value={pct} className="w-20" />
            <span className="text-xs tabular-nums text-muted-foreground">
              {fmtInt(s.countedCount)}/{fmtInt(s.itemCount)}
            </span>
          </div>
        );
      },
    },
    {
      id: "status",
      header: "الحالة",
      // التسمية العربية لا الرمز الخامّ.
      accessorFn: (s) => STATUS_BADGE[s.status]?.label ?? s.status,
      meta: { kind: "status" },
      cell: ({ row }) => <StatusBadge status={row.original.status} />,
    },
    {
      id: "dates",
      header: "التواريخ",
      accessorFn: (s) => fmtDate(s.createdAt),
      meta: { width: "date", wrap: true },
      cell: ({ row }) => {
        const s = row.original;
        return (
          <div className="text-xs text-muted-foreground">
            <p>إنشاء: {fmtDate(s.createdAt)}</p>
            {s.submittedAt ? <p>تسليم: {fmtDate(s.submittedAt)}</p> : null}
            {s.approvedAt ? <p>اعتماد: {fmtDate(s.approvedAt)}</p> : null}
          </div>
        );
      },
    },
    {
      id: "action",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const s = row.original;
        const action =
          s.status === "COUNTING"
            ? { label: "متابعة العدّ", href: `/stocktakes/${s.id}`, primary: false }
            : s.status === "REVIEW"
              ? canReview
                ? { label: "مراجعة واعتماد", href: `/stocktakes/${s.id}/review`, primary: true }
                : { label: "متابعة", href: `/stocktakes/${s.id}`, primary: false }
              : s.status === "APPROVED"
                ? canReport
                  ? { label: "التقرير", href: `/stocktakes/${s.id}/report`, primary: false }
                  : { label: "عرض", href: `/stocktakes/${s.id}`, primary: false }
                : { label: "عرض", href: `/stocktakes/${s.id}`, primary: false };
        return (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "preview",
                kind: "view",
                label: "معاينة سريعة",
                gate: { roles: ["warehouse", "manager"], operations: ["stocktakes.get"] },
                onSelect: () => setPreviewSessionId(s.id),
              },
              {
                key: "open",
                kind: action.primary ? "approve" : "view",
                label: action.label,
                href: action.href,
                gate: action.primary || (s.status === "APPROVED" && canReport)
                  ? { roles: ["manager"], operations: [action.primary ? "stocktakes.review" : "stocktakes.report"] }
                  : { roles: ["warehouse", "manager"], operations: ["stocktakes.monitor"] },
              },
            ]}
          />
        );
      },
    },
  ], [canReview, canReport, setPreviewSessionId, me.data]);

  const previewDrawer = (
    <StocktakeDetailDrawer
      sessionId={previewSessionId}
      onClose={() => {
        setPreviewSessionId(null);
        const params = new URLSearchParams(search);
        if (params.has("focus")) {
          params.delete("focus");
          navigate(`${location}${params.size ? `?${params}` : ""}`, { replace: true });
        }
      }}
      isManagerPlus={isManagerPlus}
    />
  );

  /* غير مخوَّل (كاشير/مستخدم عام): الخادم يرفض أصلاً — نعرض توجيهاً واضحاً بدل أخطاء. */
  if (me.data && !canReadList) {
    return (
      <div className="space-y-2.5">
        <PageHeader title="الجرد والتسوية" />
        <Card>
          <CardContent className="p-8 text-center text-sm text-muted-foreground">
            يتطلب عرض جلسات الجرد تفويض عرض قائمة الجرد.
          </CardContent>
        </Card>
        {previewDrawer}
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {/* الترويسة */}
      <PageHeader
        title="الجرد والتسوية"
        description="جلسات جرد مُوثّقة بخطوات واضحة: تحديد النطاق ← عدّ أعمى ← مراجعة وتدقيق ← اعتماد التسوية ← تقرير نهائي."
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button asChild size="sm" variant="outline">
              <Link href="/my-stocktake">فضاء عملي (العد الميداني)</Link>
            </Button>
            {isAdmin && (
              <Button asChild size="sm" variant="outline">
                <Link href="/reconcile">مطابقة الأرصدة</Link>
              </Button>
            )}
            {canCreate ? (
              <Button asChild size="sm">
                <Link href="/stocktakes/new">+ جلسة جرد جديدة</Link>
              </Button>
            ) : null}
          </div>
        }
      />

      {/* المؤشرات */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <Stat label="جلسات قيد العدّ الآن" value={!canReadStats ? "—" : statsQ.isLoading ? "…" : fmtInt(stats.counting)} tone="blue" />
        <Stat label="بانتظار المراجعة والاعتماد" value={!canReadStats ? "—" : statsQ.isLoading ? "…" : fmtInt(stats.review)} tone="amber" />
        <Stat
          label="آخر جرد معتمد"
          value={lastApproved ? fmtDate(lastApproved.approvedAt) : "—"}
          sub={lastApproved ? lastApproved.name : ""}
        />
        <Stat
          label="منتجات مستحقة للجرد الدوري"
          value={!canReadCycle ? "—" : cycleQ.isLoading ? "…" : fmtInt(due.length)}
          sub="حسب تصنيف ABC ودوريّاته"
        />
      </div>

      {/* فصل البدائل المدمجة (م٤) — للمدير */}
      {canLifecycleOperation(me.data, "stocktakes.splitCandidates", legacyManager) && <SplitCandidatesPanel canManage={canLifecycleOperation(me.data, "stocktakes.splitAlternative", legacyManager)} />}
      {canLifecycleOperation(me.data, "stocktakes.alternativeStockBreakdown", legacyManager) && <AlternativeStockReportPanel />}

      {/* جدول الجلسات */}
      <Card>
        <CardHeader>
          <ListToolbar
            title="جلسات الجرد"
            count={rows.length}
            loading={listQ.isLoading}
            printDisabled={rows.length === 0}
            onPrint={() => {
              printReportDoc({
                title: "سجل جلسات الجرد والتسوية",
                orientation: "landscape",
                columns: [
                  { key: "code", label: "رمز الجلسة", align: "center" },
                  { key: "name", label: "الاسم" },
                  { key: "branch", label: "الفرع" },
                  { key: "status", label: "الحالة", align: "center" },
                  { key: "createdAt", label: "تاريخ الإنشاء", align: "center" },
                ],
                rows: rows.map((r) => ({
                  code: String(r.code ?? "—"),
                  name: String(r.name ?? "—"),
                  branch: String(r.branchName ?? "—"),
                  status: r.status === "COUNTING" ? "قيد العدّ" : r.status === "REVIEW" ? "قيد المراجعة" : r.status === "APPROVED" ? "معتمدة" : "ملغاة",
                  createdAt: r.createdAt ? fmtBaghdadDate(r.createdAt) : "—",
                })),
                summary: [{ label: "عدد الجلسات", value: `${rows.length} جلسة`, large: true, bold: true, currency: false }],
              });
            }}
            filters={
              <>
                <FilterField label="الحالة">
                  <AppSelect
                    aria-label="الحالة"
                    className="h-8"
                    value={status}
                    onValueChange={(v) => {
                      setStatus(v as "" | StStatus);
                      setPage(0);
                    }}
                  >
                    <option value="">كل الحالات</option>
                    <option value="COUNTING">قيد العدّ</option>
                    <option value="REVIEW">قيد المراجعة</option>
                    <option value="APPROVED">معتمدة ومُسوّاة</option>
                    <option value="CANCELLED">ملغاة</option>
                  </AppSelect>
                </FilterField>
                {isAdmin && (
                  <FilterField label="الفرع">
                    <AppSelect
                      aria-label="الفرع"
                      className="h-8"
                      value={String(branchId)}
                      onValueChange={(v) => {
                        setBranchId(Number(v));
                        setPage(0);
                      }}
                    >
                      <option value={0}>كل الفروع</option>
                      {(branches.data ?? []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </AppSelect>
                  </FilterField>
                )}
              </>
            }
            exportSpec={{
              filename: "جلسات الجرد",
              rows,
              // تصدير شامل: يجلب كل الجلسات المطابقة للفلاتر عبر التصفّح بالـoffset (الإجراء يُعيد مصفوفة، سقف الخادم 200).
              fetchAll: () =>
                fetchAllPaged<ListRow>(
                  (offset, limit) =>
                    utils.stocktakes.list
                      .fetch({
                        status: status || undefined,
                        branchId: branchId || undefined,
                        limit,
                        offset,
                      })
                      .then((arr) => ({ rows: (arr ?? []) as ListRow[] })),
                  { pageSize: 200 }
                ).then((all) => all as SessionRow[]),
              columns: [
                { key: "code", header: "الرقم" },
                { key: "name", header: "الجلسة" },
                { key: "branchName", header: "الفرع" },
                { key: "scopeType", header: "النطاق", map: (r) => SCOPE_TYPE_LABEL[r.scopeType] ?? r.scopeType },
                { key: "scopeLabel", header: "تفصيل النطاق" },
                { key: "status", header: "الحالة", map: (r) => STATUS_BADGE[r.status]?.label ?? r.status },
                { key: "itemCount", header: "منتجات النطاق" },
                { key: "countedCount", header: "المعدود" },
                { key: "createdByName", header: "أنشأها" },
                { key: "createdAt", header: "تاريخ الإنشاء", map: (r) => fmtDate(r.createdAt) },
                { key: "submittedAt", header: "تسليم العدّ", map: (r) => fmtDate(r.submittedAt) },
                { key: "approvedAt", header: "الاعتماد", map: (r) => fmtDate(r.approvedAt) },
              ],
            }}
          />
          <p className="text-xs text-muted-foreground">
            كل جلسة تُسوّى بقيد واحد مرجعي قابل للتدقيق في حركات المخزون.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          {/*
            * الفلاتر في `ListToolbar` أعلاه (خادميّة) ⇒ `searchable={false}`؛ ولا بحثَ خادميّ
            * في عقد `stocktakes.list` فبحثٌ محلّيّ كان سيرى الصفحة وحدها ويكذب.
            * الترقيم بلا إجمالي من الخادم ⇒ `hasMore` (صفحة كاملة = قد يوجد بعدها) بدل `total`،
            * وشريط الترقيم اليدويّ حُذف كي لا يقفز شريطان معاً.
            */}
          <DataTable<SessionRow>
            columns={sessionColumns}
            data={rows}
            searchable={false}
            externalFiltersActive={status !== "" || branchId !== 0}
            loading={listQ.isLoading}
            errorState={{ isError: listQ.isError, message: listQ.error?.message, onRetry: () => listQ.refetch() }}
            serverPagination={{ page, onPageChange: setPage, pageSize: limit, hasMore: rows.length === limit, isFetching: listQ.isFetching }}
            emptyState="لا جلسات جرد مطابقة. أنشئ جلسة جديدة أو غيّر الفلاتر."
            emptyFilteredState="لا جلسات جرد مطابقة. أنشئ جلسة جديدة أو غيّر الفلاتر."
            viewKey="stocktake-sessions"
          />
        </CardContent>
      </Card>

      {/* الجرد الدوري + الدقة + ربط التدقيق المالي */}
      <div className="grid gap-3 xl:grid-cols-2">
        <CyclePlanCard
          due={due}
          loading={cycleQ.isLoading}
          canCreate={canCreate}
          isManagerPlus={!!me.data && canViewOperationData(me.data, "purchaseCost")}
          onCreate={() => {
            const ids = due.map((d) => d.variantId);
            const name = `جرد دوري مجدول — ${fmtDate(new Date())}`;
            navigate(buildNewSessionUrl(ids, name));
          }}
        />
        <div className="space-y-3">
          {canReadIra && <IraCard data={(iraQData ?? null) as IraData | null} loading={iraQ.isLoading} />}
          {canReadQuality && <CounterQualityCard data={cqQData ?? null} loading={cqQ.isLoading} />}
          {isManagerPlus && (
            <ReconDriftCard
              isAdmin={isAdmin}
              loading={reconQ.isLoading}
              inventory={isAdmin ? ((reconQ.data?.inventory ?? []) as Array<{ id: number; actual: string; drift: string }>) : []}
              runAt={isAdmin ? (reconQ.data?.runAt ?? null) : null}
              onCreate={(ids) => {
                navigate(buildNewSessionUrl(ids, "جرد تحقّق — انحرافات التدقيق المالي"));
              }}
            />
          )}
        </div>
      </div>

      {/* الصلاحيات والتحكمات الإدارية */}
      {me.data && hasOperationPolicy(me.data) ? <p className="text-sm text-muted-foreground">تُحدّد العمليات المسموحة لهذا الحساب من تفويضات الدور والمستخدم.</p> : <Card>
        <CardHeader>
          <p className="text-base font-semibold">الصلاحيات والتحكمات الإدارية</p>
          <p className="text-xs text-muted-foreground">
            ما يستطيع كل دور فعله في دورة الجرد — مطبَّقة في الخادم وتنعكس على الواجهة.
          </p>
        </CardHeader>
        <CardContent className="p-2">
          {/* مصفوفة صلاحيات ثابتة (مرجع للقارئ) — مُضمَّنة بلا بحثٍ ولا ترقيم. */}
          <DataTable<PermissionMatrixRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={permissionMatrixColumns}
            data={PERMISSION_MATRIX}
            emptyText="لا صلاحيات معرّفة."
          />
        </CardContent>
      </Card>}

      {previewDrawer}
    </div>
  );
}

/* ─────────── خطة الجرد الدوري (Cycle Counting — ABC) ─────────── */

function CyclePlanCard({
  due,
  loading,
  canCreate,
  isManagerPlus,
  onCreate,
}: {
  due: CycleRow[];
  loading: boolean;
  canCreate: boolean;
  isManagerPlus: boolean;
  onCreate: () => void;
}) {
  const shown = due.slice(0, 6);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-base font-semibold">الجرد الدوري المقترح (تصنيف ABC)</p>
            <p className="text-xs text-muted-foreground">
              فئة A (عالي القيمة/الحركة) شهرياً · B فصلياً · C نصف سنوياً — ربع ساعة أسبوعياً بدل جرد سنوي مرهق.
            </p>
          </div>
          <Button size="sm" disabled={!canCreate || due.length === 0} onClick={onCreate}>
            إنشاء جلسة للمستحق ({fmtInt(due.length)})
          </Button>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className="divide-y">
          {shown.map((r) => (
            <div key={r.variantId} className="flex items-center gap-3 px-4 py-2.5 text-sm">
              <span
                className={`grid size-7 shrink-0 place-items-center rounded-md text-xs font-bold ${
                  r.abc === "A"
                    ? "badge-stock-out"
                    : r.abc === "B"
                      ? "badge-stock-low"
                      : "bg-muted text-muted-foreground"
                }`}
              >
                {r.abc}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">
                  {r.productName}{" "}
                  {variantDescriptor(r) ? <span className="font-normal text-muted-foreground">{variantDescriptor(r)}</span> : null}
                  <span className="mr-1 font-mono text-2xs font-normal text-muted-foreground" dir="ltr">
                    {r.sku}
                  </span>
                </p>
                <p className="text-2xs text-muted-foreground">
                  دوريّته: {r.freqLabel} · آخر جرد: {r.lastCountedAt ? fmtDate(r.lastCountedAt) : "لم يُجرد بعد"}
                  {isManagerPlus && r.annualValue ? <> · قيمة سنوية: {fmt(r.annualValue)} د.ع</> : null}
                </p>
              </div>
              <span
                className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                  r.daysOver == null || r.daysOver > 60 ? "badge-stock-out" : "badge-stock-low"
                }`}
              >
                {r.daysOver == null ? "لم يُجرد" : `متأخر ${fmtInt(r.daysOver)} يوماً`}
              </span>
            </div>
          ))}
          {loading && <LoadingState />}
          {!loading && due.length === 0 && (
            <p className="inline-flex w-full items-center justify-center gap-1.5 p-6 text-center text-sm text-muted-foreground">
              <Check aria-hidden className="size-4" /> لا منتجات مستحقة — الخطة الدورية مكتملة.
            </p>
          )}
          {due.length > shown.length && (
            <p className="px-4 py-2 text-xs text-muted-foreground">
              …و{fmtInt(due.length - shown.length)} منتجات أخرى مستحقة — تُضمّ كلها للجلسة.
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/* ─────────── مؤشر دقة المخزون IRA (مدير+) ─────────── */

function IraCard({ data, loading }: { data: IraData | null; loading: boolean }) {
  const branches = data?.branches ?? [];
  const workers = data?.workers ?? [];
  return (
    <Card>
      <CardHeader>
        <p className="text-base font-semibold">دقة سجلات المخزون (IRA)</p>
        <p className="text-xs text-muted-foreground">
          نسبة المنتجات المطابقة تماماً في الجرد — تُحدّث مع كل جلسة معتمدة.
        </p>
      </CardHeader>
      <CardContent className="space-y-4 pt-0">
        {loading && <LoadingState />}
        {!loading && branches.length === 0 && (
          <p className="py-4 text-center text-sm text-muted-foreground">
            تُحتسب الدقة بعد اعتماد أول جلسة جرد.
          </p>
        )}
        {branches.map((b) => {
          const months = b.months ?? [];
          const cur = months.length ? months[months.length - 1].ira : null;
          return (
            <div key={b.branchId}>
              <div className="mb-1 flex items-baseline justify-between text-sm">
                <span className="font-semibold">{b.name}</span>
                <span
                  className={`font-bold tabular-nums ${
                    cur != null && cur >= 95 ? "text-[var(--status-active)]" : "text-[var(--stock-low)]"
                  }`}
                >
                  {cur == null ? "—" : `${cur.toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 1 })}٪`}
                </span>
              </div>
              <div className="flex h-9 items-end gap-1">
                {months.map((m, i) => {
                  // ira قد تكون null (شهر بلا جلسة معتمدة) ⇒ عمود رمادي مُسطّح بلا قراءة، بلا فكّ مرجع null.
                  const hasData = m.ira != null;
                  return (
                    <div
                      key={m.ym}
                      className={`flex-1 rounded-sm ${
                        !hasData ? "bg-muted" : i === months.length - 1 ? "bg-primary" : "bg-primary/20"
                      }`}
                      title={
                        hasData
                          ? `${m.ym}: ${m.ira!.toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 1 })}٪`
                          : `${m.ym}: لا بيانات`
                      }
                      style={{ height: hasData ? `${Math.max(8, (m.ira! - 80) * 5)}%` : "8%" }}
                    />
                  );
                })}
                {months.length === 0 && <p className="text-xs text-muted-foreground">لا جلسات معتمدة لهذا الفرع بعد.</p>}
              </div>
            </div>
          );
        })}
        {workers.length > 0 && (
          <div className="border-t pt-3">
            <p className="mb-2 text-xs font-semibold text-muted-foreground">دقة عمّال الجرد (من الجلسات المعتمدة)</p>
            <div className="space-y-1.5">
              {workers.map((w) => (
                <div key={w.name} className="flex items-center gap-2 text-sm">
                  <span className="w-36 truncate" title={`${fmtInt(w.counts)} عدّة معتمدة`}>
                    {w.name}
                  </span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-[var(--status-active)]"
                      style={{ width: `${Math.max(0, Math.min(100, w.accuracy))}%` }}
                    />
                  </div>
                  <span className="w-14 text-start text-xs font-bold tabular-nums">
                    {w.accuracy.toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 1 })}٪
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ─────────── جودة العدّاد: انضباط المسح (م٥، مدير+) ─────────── */

type CounterQualityData = RouterOutputs["stocktakes"]["counterQuality"];

function CounterQualityCard({ data, loading }: { data: CounterQualityData | null; loading: boolean }) {
  const workers = data?.workers ?? [];
  const windowDays = data?.windowDays ?? 90;
  return (
    <Card>
      <CardHeader>
        <p className="text-base font-semibold">جودة العدّ: انضباط المسح</p>
        <p className="text-xs text-muted-foreground">
          نسبة العدّات التي تمّت بمسحٍ فعليّ للباركود مقابل الإدخال اليدويّ المُخوَّل — آخر {fmtInt(windowDays)} يوماً.
          العدّاد الأدنى انضباطاً يستحقّ المتابعة.
        </p>
      </CardHeader>
      <CardContent className="space-y-2 pt-0">
        {loading && <LoadingState />}
        {!loading && workers.length === 0 && (
          <p className="py-4 text-center text-sm text-muted-foreground">
            لا عدّات موسومة بطريقة إدخال بعد.
          </p>
        )}
        {workers.map((w) => {
          const good = w.scanPct != null && w.scanPct >= 90;
          return (
            <div key={w.name} className="flex items-center gap-2 text-sm">
              <span
                className="w-32 truncate"
                title={`${fmtInt(w.total)} عدّة · يدويّ ${fmtInt(w.manual)} · قائمة ${fmtInt(w.searchPick)}${
                  w.untagged ? ` · بلا وسم ${fmtInt(w.untagged)}` : ""
                }`}
              >
                {w.name}
              </span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full ${good ? "bg-[var(--status-active)]" : "bg-[var(--stock-low)]"}`}
                  style={{ width: `${Math.max(0, Math.min(100, w.scanPct ?? 0))}%` }}
                />
              </div>
              <span className="w-12 text-start text-xs font-bold tabular-nums">
                {w.scanPct == null
                  ? "—"
                  : `${w.scanPct.toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 1 })}٪`}
              </span>
            </div>
          );
        })}
        {workers.some((w) => w.untagged > 0) && (
          <p className="pt-1 text-2xs text-muted-foreground">
            «بلا وسم» = عدّات موبايل/إرث لا تُحتسب في النسبة.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/* ─────────── انحرافات تدقيق التوافق المالي ─────────── */

function ReconDriftCard({
  isAdmin,
  loading,
  inventory,
  runAt,
  onCreate,
}: {
  isAdmin: boolean;
  loading: boolean;
  inventory: Array<{ id: number; actual: string; drift: string }>;
  runAt: string | Date | null;
  onCreate: (ids: number[]) => void;
}) {
  const ids = Array.from(new Set(inventory.map((r) => r.id)));
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-base font-semibold">انحرافات من تدقيق التوافق المالي</p>
            <p className="text-xs text-muted-foreground">
              منتجات رصدها فحص التوافق المالي — حوّلها لجلسة جرد تحقّق بضغطة.
            </p>
          </div>
          {isAdmin && (
            <Button size="sm" variant="outline" disabled={ids.length === 0} onClick={() => onCreate(ids)}>
              أنشئ جلسة جرد لها
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {!isAdmin ? (
          <p className="p-6 text-sm text-muted-foreground">
            فحص التوافق المالي صلاحية مدير النظام — عند رصد انحرافات تُحال لجلسة جرد تحقّق من شاشة «تدقيق التوافق».
          </p>
        ) : loading ? (
          <LoadingState message="جارٍ الفحص…" />
        ) : inventory.length === 0 ? (
          <p className="inline-flex w-full items-center justify-center gap-1.5 p-6 text-center text-sm text-muted-foreground">
            <Check aria-hidden className="size-4" /> لا انحرافات مخزون في آخر فحص.
          </p>
        ) : (
          <div className="divide-y">
            {inventory.slice(0, 6).map((d, i) => (
              <div key={`${d.id}-${i}`} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                <span className="grid size-7 shrink-0 place-items-center rounded-md badge-stock-out">
                  <AlertTriangle aria-hidden className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">
                    متغيّر رقم <span className="font-mono tabular-nums" dir="ltr">{fmtInt(d.id)}</span>
                  </p>
                  <p className="text-2xs text-muted-foreground">
                    رصيد سالب رُصد في الفحص الأخير (الرصيد الحالي: {formatQuantity(d.actual)})
                  </p>
                </div>
                <Link
                  href={`/inventory-movements?variantId=${d.id}`}
                  className="text-xs font-semibold text-primary hover:underline"
                >
                  الحركات ↗
                </Link>
              </div>
            ))}
            {inventory.length > 6 && (
              <p className="px-4 py-2 text-xs text-muted-foreground">
                …و{fmtInt(inventory.length - 6)} انحرافات أخرى — تُضمّ كلها للجلسة.
              </p>
            )}
            <p className="px-4 py-2 text-2xs text-muted-foreground">
              آخر فحص: {fmtDateTime(runAt)} ·{" "}
              <Link href="/reconcile" className="font-semibold text-primary hover:underline">
                فتح شاشة تدقيق التوافق ↗
              </Link>
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
