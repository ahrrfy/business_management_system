// «لوحة الإنجاز» — تبويب في hub التقارير (وحدة الأهداف والعمولات، S5).
//
// عرض حيّ لشهرٍ مُنتقى بلا حاجة لتشغيلة: ترتيب البائعين بصافي المبيعات (نفس محرّك
// التشغيلات قراءةً — رقم اللوحة = رقم التشغيلة لحظتها). العمولة «تقديرية» حتى الاعتماد.
// البوّابة: تقرير قراءة (مدير/محاسب/مدقّق + منح صريح) — الخادم هو الحاكم.
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Button } from "@/components/ui/button";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { MonthPicker, thisMonth } from "@/components/form/MonthPicker";
import { PageHeader } from "@/components/PageHeader";


import { exportRows } from "@/lib/export";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { Crown, FileDown, Printer, Target, TrendingDown, Wallet, X } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { useMemo, useState } from "react";
import { LeaderboardPodium } from "@/components/commissions/LeaderboardPodium";

function StatCard({ label, value, sub, accent, icon }: { label: string; value: string; sub?: string; accent?: string; icon: React.ReactNode }) {
  return (
    <Card className="py-1 gap-0">
      <CardContent className="px-2.5 py-0">
        <div className="flex items-center justify-between gap-1">
          <div className="text-muted-foreground text-2xs font-semibold truncate">{label}</div>
          <span style={{ color: accent }}>{icon}</span>
        </div>
        <div className="text-sm font-bold tabular-nums leading-tight" dir="ltr" style={{ color: accent }}>{value}</div>
        {sub && <div className="text-muted-foreground text-2xs leading-tight">{sub}</div>}
      </CardContent>
    </Card>
  );
}

function Bar({ pct }: { pct: number }) {
  const reached = pct >= 100;
  return (
    <div className="min-w-28">
      <div className="text-2xs tabular-nums" dir="ltr">
        <span className={reached ? "text-money-positive font-bold" : "text-muted-foreground"}>{pct.toFixed(1)}%</span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="نسبة تحقيق الهدف" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded-full ${reached ? "bg-[var(--money-positive)]" : "bg-primary"}`} style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
    </div>
  );
}

export default function CommissionLeaderboard() {
  const me = trpc.auth.me.useQuery();
  const [period, setPeriod] = useState(thisMonth());
  const q = trpc.commissions.performance.leaderboard.useQuery(
    { period },
    {
      staleTime: 30_000,
      refetchInterval: 30_000,
      refetchOnWindowFocus: true,
    },
  );
  const rows = q.data?.rows ?? [];

  // فلتر فرع + بحث موظف — يُطبّق بشكل موحّد على البطاقات والمنصة والجدول معاً.
  const [f, setF] = useUrlFilters({ q: "", branch: "" });
  const filteredRows = useMemo(() => {
    const needle = f.q.trim().toLowerCase();
    return rows.filter((r) => {
      if (f.branch && r.branchName !== f.branch) return false;
      if (needle && !r.employeeName.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [rows, f.q, f.branch]);
  const branchOptions = useMemo(() => {
    const names = new Set<string>();
    for (const r of rows) if (r.branchName) names.add(r.branchName);
    return Array.from(names).sort((a, b) => a.localeCompare(b, "ar"));
  }, [rows]);

  const filteredStats = useMemo(() => {
    let eff = D(0);
    let targ = D(0);
    let targEff = D(0);
    let withTarget = 0;
    let reached = 0;
    let below50 = 0;
    for (const r of filteredRows) {
      const eb = D(r.effectiveBase ?? 0);
      eff = eff.plus(eb);
      if (r.target != null && D(r.target).gt(0)) {
        withTarget++;
        targ = targ.plus(D(r.target));
        targEff = targEff.plus(eb);
        const pctVal = Number(r.achievementPct ?? 0);
        if (pctVal >= 100) reached++;
        else if (pctVal < 50) below50++;
      }
    }
    return {
      effectiveBase: eff.toFixed(2),
      target: targ.toFixed(2),
      ratio: targ.gt(0) ? `${targEff.div(targ).times(100).toDecimalPlaces(0)}%` : "—",
      withTarget,
      reached,
      below50,
    };
  }, [filteredRows]);

  function exportExcel() {
    exportRows(filteredRows, {
      filename: `لوحة-الإنجاز-${period}`,
      title: `لوحة إنجاز المبيعات ${period} (أرقام حيّة — العمولة تقديرية)`,
      columns: [
        { key: "rank", header: "#" },
        { key: "employeeName", header: "الموظف" },
        { key: "branchName", header: "الفرع" },
        { key: "planName", header: "الخطة" },
        { key: "sales", header: "المبيعات", money: true },
        { key: "returns", header: "المرتجعات", money: true },
        { key: "effectiveBase", header: "المبلغ المحتسَب عليه", money: true },
        { key: "target", header: "الهدف", money: true },
        { key: "achievementPct", header: "نسبة التحقيق ٪" },
        { key: "projectedCommission", header: "العمولة المتوقّعة", money: true },
      ],
    });
  }
  /** أعمدة لوحة صدارة العمولات — الترتيب من الخادم (rank)، فلا فرزَ يعيد ترتيب اللوحة. */
  const leaderboardColumns = useMemo<ColumnDef<(typeof filteredRows)[number], unknown>[]>(() => [
    {
      id: "rank", header: "#", enableSorting: false,
      accessorFn: (r) => r.rank,
      cell: ({ row }) => (
        <span className={`inline-flex size-6 items-center justify-center rounded-full text-xs font-bold ${row.original.rank === 1 ? "bg-[var(--sem-pos)] text-background" : row.original.rank <= 3 ? "bg-primary/15 text-primary" : "text-muted-foreground"}`}>
          {row.original.rank}
        </span>
      ),
      meta: { kind: "number", width: "id" },
    },
    {
      id: "employee", header: "الموظف", enableSorting: false,
      accessorFn: (r) => r.employeeName,
      cell: ({ row }) => {
        const r = row.original;
        const photo = (r as any).photoUrl;
        return (
          <div className="flex items-center gap-2.5">
            <div className="relative size-8 shrink-0 overflow-hidden rounded-full border border-border bg-muted">
              {photo ? (
                <img src={photo} alt={r.employeeName} className="size-full object-cover" />
              ) : (
                <div className="grid size-full place-items-center bg-primary/10 text-2xs font-bold text-primary">
                  {r.employeeName.slice(0, 2)}
                </div>
              )}
            </div>
            <div>
              <div className="font-bold text-foreground whitespace-nowrap">{r.employeeName}</div>
              <div className="max-w-[11rem] truncate text-2xs text-muted-foreground" title={r.planName}>{r.planName}</div>
            </div>
          </div>
        );
      },
      meta: { kind: "text", wrap: true },
    },
    {
      id: "branch", header: "الفرع", enableSorting: false,
      accessorFn: (r) => r.branchName || "—",
      cell: ({ row }) => <span className="whitespace-nowrap text-muted-foreground">{row.original.branchName || "—"}</span>,
      meta: { kind: "text" },
    },
    { id: "sales", header: "المبيعات", enableSorting: false, accessorFn: (r) => Number(r.sales), cell: ({ row }) => iqd(row.original.sales), meta: { kind: "money" } },
    {
      id: "returns", header: "المرتجعات", enableSorting: false,
      accessorFn: (r) => Number(r.returns),
      cell: ({ row }) => <span className="text-money-negative">{Number(row.original.returns) > 0 ? `−${iqd(row.original.returns)}` : "—"}</span>,
      meta: { kind: "money" },
    },
    {
      id: "consigDeduction", header: "خصم الأمانة", enableSorting: false,
      accessorFn: (r) => Number(r.consigDeduction ?? 0),
      cell: ({ row }) => <span className="text-muted-foreground">{Number(row.original.consigDeduction ?? 0) > 0 ? `−${iqd(row.original.consigDeduction)}` : "—"}</span>,
      meta: { kind: "money" },
    },
    {
      id: "effectiveBase", header: "المبلغ المحتسَب عليه", enableSorting: false,
      accessorFn: (r) => Number(r.effectiveBase),
      cell: ({ row }) => <span className="font-medium">{iqd(row.original.effectiveBase)}</span>,
      meta: { kind: "money" },
    },
    {
      id: "target", header: "هدفه", enableSorting: false,
      accessorFn: (r) => (r.target == null ? -1 : Number(r.target)),
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.target != null ? iqd(row.original.target) : "—"}</span>,
      meta: { kind: "money" },
    },
    {
      id: "achievementPct", header: "نسبة التحقيق", enableSorting: false,
      accessorFn: (r) => (r.achievementPct == null ? -1 : Number(r.achievementPct)),
      cell: ({ row }) => row.original.achievementPct != null
        ? <Bar pct={Number(row.original.achievementPct)} />
        : <span className="inline-block rounded-full px-2 py-0.5 text-2xs badge-stock-low">بلا هدف</span>,
      meta: { kind: "text" },
    },
    {
      id: "projectedCommission", header: "العمولة المتوقّعة", enableSorting: false,
      accessorFn: (r) => Number(r.projectedCommission),
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="font-bold">{iqd(row.original.projectedCommission)}</div>
          {Number(row.original.perInvoiceCommission ?? 0) > 0 && (
            <div className="text-2xs text-muted-foreground">
              فواتير: {iqd(row.original.perInvoiceCommission)} ({row.original.eligibleInvoiceShareCount})
            </div>
          )}
          {me.data?.isOwner && Number(row.original.splitSuspectCount ?? 0) > 0 && (
            <div className="text-2xs font-semibold text-[var(--sem-warn)]">
              تجزئة مشتبهة: {row.original.splitSuspectCount}
            </div>
          )}
        </div>
      ),
      meta: { kind: "money" },
    },
  ], [me.data?.isOwner]);

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="لوحة الإنجاز"
        description="ترتيب البائعين بصافي مبيعاتهم مقابل الأهداف الشهرية (عمولات تقديرية للمتابعة)."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <MonthPicker value={period} onChange={setPeriod} ariaLabel="شهر اللوحة" />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={filteredRows.length === 0}
              onClick={() => {
                printReportDoc({
                  title: "لوحة إنجاز المبيعات والعمولات التقديرية",
                  orientation: "landscape",
                  headerExtra: [{ label: "الشهر", value: period }],
                  columns: [
                    { key: "name", label: "الموظف / البائع" },
                    { key: "base", label: "صافي المبيعات", align: "left" },
                    { key: "target", label: "الهدف الشهري", align: "left" },
                    { key: "pct", label: "نسبة التحقيق", align: "center" },
                    { key: "comm", label: "العمولة التقديرية", align: "left" },
                  ],
                  rows: filteredRows.map((r) => ({
                    name: r.employeeName,
                    base: iqd(r.effectiveBase),
                    target: r.target ? iqd(r.target) : "بلا هدف",
                    pct: r.achievementPct != null ? `${r.achievementPct}%` : "—",
                    comm: iqd(r.projectedCommission),
                  })),
                  summary: [
                    { label: "إجمالي المبيعات", value: iqd(filteredStats.effectiveBase) },
                    { label: "إجمالي الأهداف", value: iqd(filteredStats.target) },
                    { label: "نسبة التحقيق", value: String(filteredStats.ratio), large: true, bold: true, currency: false },
                  ],
                });
              }}
            >
              <Printer aria-hidden className="size-4" /> طباعة A4
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={exportExcel} disabled={filteredRows.length === 0}>
              <FileDown aria-hidden className="size-4" /> Excel
            </Button>
          </div>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <StatCard
          label="المبيعات مقابل الأهداف"
          value={filteredStats.ratio}
          sub={`${iqd(filteredStats.effectiveBase)} من ${iqd(filteredStats.target)} د.ع`}
          icon={<Target className="size-4" />}
        />
        <StatCard
          label="الأفضل أداءً"
          value={filteredRows[0] ? filteredRows[0].employeeName.split(" ").slice(0, 2).join(" ") : "—"}
          sub={filteredRows[0] ? `${iqd(filteredRows[0].effectiveBase)} د.ع` : undefined}
          accent="var(--sem-info)"
          icon={<Crown aria-hidden className="size-4" />}
        />
        <StatCard
          label="حقّقوا هدفهم"
          value={`${filteredStats.reached}/${filteredStats.withTarget}`}
          sub="موظف بلغ 100% من هدفه"
          accent="var(--sem-pos)"
          icon={<Wallet aria-hidden className="size-4" />}
        />
        <StatCard
          label="دون 50%"
          value={String(filteredStats.below50)}
          sub="يحتاجون متابعة"
          accent="var(--money-negative)"
          icon={<TrendingDown aria-hidden className="size-4" />}
        />
      </div>

      <LeaderboardPodium
        rows={filteredRows}
        period={period}
        onRefresh={() => q.refetch()}
        isRefetching={q.isRefetching}
      />

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <CardTitle>ترتيب شهر {period} — {filteredRows.length} بائعاً</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <UnifiedSearchInput barcode={false} debounceMs={0} value={f.q} onChange={(val) => setF({ q: val })} placeholder="بحث بالموظف…" aria-label="بحث بالموظف" className="h-8 w-full sm:w-44" wrapperClassName="min-w-40" />
            <AppSelect aria-label="تصفية حسب الفرع" value={f.branch} onValueChange={(v) => setF({ branch: v })} className="h-8 w-36" size="sm" placeholder="كل الفروع">
              <option value="">كل الفروع</option>
              {branchOptions.map((name) => <option key={name} value={name}>{name}</option>)}
            </AppSelect>
            {(f.q.trim() !== "" || f.branch !== "") && (
              <Button variant="ghost" size="sm" onClick={() => setF({ q: "", branch: "" })} className="text-muted-foreground">
                <X aria-hidden className="size-4" /> مسح
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            columns={leaderboardColumns}
            data={filteredRows}
            loading={q.isLoading}
            searchable={false}
            getRowClassName={(r) => (r.rank <= 3 ? "bg-accent/30" : undefined)}
            emptyText={rows.length === 0
              ? "لا بائعين مرتبطين بخطة فعّالة لهذا الشهر — اربطهم بالخطط من: الموارد البشرية ← خطط العمولات."
              : "لا بائعين مطابقين للفلاتر."}
          />
        </CardContent>
      </Card>
    </div>
  );
}
