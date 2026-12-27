// تقرير المصروفات — المصروفات الفعّالة مصنّفةً حسب الفئة + أكبر جهات الصرف.
// عرض (تبويبان) + تصدير Excel + طباعة A4 (ReportShell + PeriodFilter + printReportDoc).
// ⚠️ يشمل المصروفات الفعّالة فقط (expenseStatus='ACTIVE') ضمن تاريخ المصروف.
import { useMemo, useState } from "react";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { Link } from "wouter";
import { ExternalLink } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, DEFAULT_PERIOD, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

import { D, fmtAr, formatIqd } from "@/lib/money";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";

type ER = RouterOutputs["reports"]["expensesReport"];
type Tab = "category" | "payee";

// حدّ جهات الصرف — كان صلباً ٢٠ صامتاً؛ الآن أعلى بكثير (الخادم يقبل حتى ٢٠٠).
const PAYEE_LIMIT = 100;

const NOTE = `يشمل المصروفات الفعّالة (غير الملغاة) ضمن تاريخ المصروف. حسب الفرع المحدّد. أعلى ${PAYEE_LIMIT} جهة صرف.`;
const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export default function ExpensesReport() {
  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [branchId, setBranchId] = useState<number | "">("");
  const [tab, setTab] = useState<Tab>("category");
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const effectiveBranch = resolveScopedBranchFilter(me.data, branchId);
  const q = trpc.reports.expensesReport.useQuery({
    from: period.from,
    to: period.to,
    branchId: effectiveBranch,
    payeeLimit: PAYEE_LIMIT,
  });
  const er: ER | undefined = q.data;

  const kpis: KpiItem[] = er
    ? [
        { label: "إجمالي المصروفات", value: fmtAr(er.total), tone: "warning" },
        { label: "عدد الفئات", value: String(er.byCategory.length), tone: "info" },
        { label: `جهات الصرف (أعلى ${PAYEE_LIMIT})`, value: String(er.byPayee.length), tone: "info" },
      ]
    : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  const activeRows = useMemo(() => {
    if (!er) return [] as { label: string; amount: string; count: number }[];
    return tab === "category"
      ? er.byCategory.map((c) => ({ label: c.label, amount: c.amount, count: c.count }))
      : er.byPayee.map((p) => ({ label: p.payee, amount: p.amount, count: p.count }));
  }, [er, tab]);

  function onExport() {
    if (!er) return;
    const isCat = tab === "category";
    exportRows(activeRows, {
      filename: `المصروفات-${isCat ? "حسب-الفئة" : "حسب-جهة-الصرف"}-${period.from}-${period.to}`,
      title: isCat ? "تقرير المصروفات - حسب الفئة" : "تقرير المصروفات - حسب جهة الصرف",
      meta: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
      ],
      columns: [
        { key: "label", header: isCat ? "الفئة" : "جهة الصرف" },
        { key: "amount", header: "المبلغ", map: (r) => Number(r.amount) },
        { key: "count", header: "العدد", map: (r) => r.count },
      ],
    });
  }

  function onPrint() {
    if (!er) return;
    const isCat = tab === "category";
    printReportDoc({
      title: isCat ? "تقرير المصروفات — حسب الفئة" : "تقرير المصروفات — حسب جهة الصرف",
      headerExtra: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
      ],
      note: NOTE,
      columns: [
        { key: "label", label: isCat ? "الفئة" : "جهة الصرف" },
        { key: "amount", label: "المبلغ", align: "left" },
        { key: "count", label: "العدد", align: "left" },
      ],
      rows: activeRows.map((r) => ({ label: r.label, amount: fmtAr(r.amount), count: String(r.count) })),
      showIndex: true,
      summary: [{ label: "إجمالي المصروفات", value: formatIqd(er.total), large: true, bold: true }],
    });
  }
  const buildExpensesHref = (rowQuery?: string) => {
    const sp = new URLSearchParams();
    if (effectiveBranch != null) sp.set("branch", String(effectiveBranch));
    if (period.from) sp.set("from", period.from);
    if (period.to) sp.set("to", period.to);
    if (rowQuery && rowQuery !== "—") sp.set("q", rowQuery);
    const qs = sp.toString();
    return qs ? `/expenses?${qs}` : "/expenses";
  };

  /**
   * أعمدة تقرير المصروفات + ذيل الإجماليات.
   * الرأس الأوّل يتبدّل مع التبويب (فئة / جهة صرف) — لذلك الأعمدة تعتمد على `tab`.
   */
  const expenseColumns = useMemo<ColumnDef<(typeof activeRows)[number], unknown>[]>(() => [
    {
      id: "label", header: tab === "category" ? "الفئة" : "جهة الصرف",
      accessorFn: (r) => r.label,
      cell: ({ row }) => (
        <Link
          href={buildExpensesHref(row.original.label)}
          className="font-medium text-primary hover:underline"
        >
          {row.original.label}
        </Link>
      ),
      footer: () => (er ? "الإجمالي" : null),
      meta: { kind: "text", wrap: true },
    },
    {
      id: "amount", header: "المبلغ",
      accessorFn: (r) => Number(r.amount),
      cell: ({ row }) => <span className="text-money-negative">{fmtAr(row.original.amount)}</span>,
      footer: () => (er ? fmtAr(activeRows.reduce((s, r) => s.plus(D(r.amount || 0)), D(0)).toFixed(2)) : null),
      meta: { kind: "money" },
    },
    {
      id: "count", header: "العدد",
      accessorFn: (r) => Number(r.count),
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.count}</span>,
      footer: () => (er ? fmtAr(activeRows.reduce((s, r) => s + Number(r.count || 0), 0)) : null),
      meta: { kind: "number" },
    },
      ], [tab, er, activeRows, effectiveBranch, period.from, period.to]);

  return (
    <ReportShell
      title="تقرير المصروفات"
      description="المصروفات الفعّالة مصنّفةً حسب الفئة وأكبر جهات الصرف."
      note={NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!er}
      printDisabled={!er}
      actions={
        <Link href={buildExpensesHref()}>
          <Button variant="outline" size="sm" className="gap-1.5">
            <ExternalLink aria-hidden className="size-3.5" />
            فتح سجلّ المصروفات
          </Button>
        </Link>
      }
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <PeriodFilter value={period} onChange={setPeriod} />
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={String(branchId)}
              onValueChange={(value) => setBranchId(value ? Number(value) : "")}
              allOptionLabel="الكل"
            />
          </div>
        </div>
      }
    >
      {/* تبويبا العرض */}
      <div
        role="tablist"
        aria-label="تبويب عرض تقرير المصروفات"
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
            e.preventDefault();
            const next: Tab = e.key === "Home" ? "category" : e.key === "End" ? "payee" : tab === "category" ? "payee" : "category";
            setTab(next);
            const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            btns[next === "category" ? 0 : 1]?.focus();
          }
        }}
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden w-fit"
      >
        {([
          { key: "category" as Tab, label: "حسب الفئة" },
          { key: "payee" as Tab, label: "حسب جهة الصرف" },
        ]).map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            tabIndex={tab === t.key ? 0 : -1}
            aria-selected={tab === t.key}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            onClick={() => setTab(t.key)}
            className={`inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
              tab === t.key
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent font-medium text-muted-foreground hover:text-foreground"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <Card>
        <CardContent className="p-0">
          <DataTable
            columns={expenseColumns}
            data={activeRows}
            loading={q.isLoading}
            searchable={false}
            errorState={{ isError: q.isError, message: q.error?.message, onRetry: () => void q.refetch() }}
            emptyText="لا مصروفات في الفترة."
          />
        </CardContent>
      </Card>
    </ReportShell>
  );
}
