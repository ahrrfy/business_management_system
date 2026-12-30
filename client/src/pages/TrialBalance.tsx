// ميزان مراجعة رسمي من journalEntries/journalLines — افتتاح، حركة، وختام لكل حساب قابل للترحيل.
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { AppSelect } from "@/components/ui/AppSelect";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertTriangle, CheckCircle2, Info } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { DataTable } from "@/components/data-table/DataTable";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import {
  DEFAULT_PERIOD,
  PeriodFilter,
  type PeriodValue,
} from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { ErrorState } from "@/components/PageState";
import { D, fmtAr } from "@/lib/money";
import { exportRows } from "@/lib/export";
import { cn } from "@/lib/utils";
import { clampDoubleEntryReportPeriod } from "@/lib/doubleEntryReportPeriod";
import { doubleEntryRoleLabel } from "@/lib/doubleEntryRoleLabels";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { ACCOUNT_CATEGORY_SINGULAR_LABELS } from "@shared/terms";

const LEDGER_MODE_AR: Record<string, string> = {
  ACTIVE: "الدفتر الفعال",
  SHADOW: "المطابقة الموازية (وضع الظل)",
  OFF: "متوقف",
};

type Report = RouterOutputs["reports"]["trialBalance"];
type Row = Report["rows"][number];

const TYPE_LABEL: Record<string, string> = ACCOUNT_CATEGORY_SINGULAR_LABELS;
const selectCls =
  "h-9 rounded-md border border-input bg-background px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function moneyCell(value: string) {
  return D(value).isZero() ? "—" : fmtAr(value);
}

function LedgerModeNotice({ report, availableFrom }: { report: Report; availableFrom: string | null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        {report.mode === "SHADOW" ? (
          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--sem-warn)]" title="القيود المزدوجة تُكتب في وضع الظل ولا تصبح مصدراً معتمداً قبل التفعيل الرسمي للدفتر.">
            <Info aria-hidden className="size-3.5 shrink-0" />
            للمطابقة فقط (وضع الظل منذ {report.shadowStartedAt ?? "غير مسجّل"}) — الدفتر المعتمد ما زال المبسّط.
          </span>
        ) : report.mode === "OFF" ? (
          <span className="inline-flex items-center gap-2 font-semibold text-foreground">
            <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-[var(--sem-warn)]" />
            <span>الدفتر المزدوج متوقف.</span>
            <Link href="/statutory-accounting">
              <span className="font-medium text-primary underline underline-offset-4 hover:opacity-80">
                إعداد النظام المحاسبي الموحد
              </span>
            </Link>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--sem-pos)]">
            <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />
            الدفتر المزدوج مفعل رسمياً.
          </span>
        )}
      </div>
      {availableFrom && (
        <span className="text-muted-foreground" title="لا يتضمن هذا الميزان أرباحاً أو خسائر سبقت لقطة القطع؛ ضُبطت بداية الفترة تلقائياً لحماية دقة التقرير.">
          بداية تغطية الدورة: <strong className="font-mono text-foreground" dir="ltr">{availableFrom}</strong>
        </span>
      )}
    </div>
  );
}

export default function TrialBalance() {
  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [branchId, setBranchId] = useState<number | "">("");
  const me = trpc.auth.me.useQuery();
  const canChooseBranch = me.data?.role === "admin" || me.data?.isOwner === true;
  const branches = trpc.branches.list.useQuery(undefined, {
    enabled: canChooseBranch,
  });
  const availability = trpc.reports.doubleEntryReportAvailability.useQuery();
  const availableFrom = availability.data?.availableFrom ?? null;
  useEffect(() => {
    setPeriod((current) =>
      clampDoubleEntryReportPeriod(current, availableFrom),
    );
  }, [availableFrom]);
  const input = {
    from: period.from,
    to: period.to,
    branchId: canChooseBranch && branchId ? Number(branchId) : undefined,
  };
  const q = trpc.reports.trialBalance.useQuery(input, {
    enabled: Boolean(
      period.from &&
      period.to &&
      period.from <= period.to &&
      (!availableFrom || period.from >= availableFrom),
    ),
  });
  const report = q.data;

  const columns = useMemo<ColumnDef<Row, unknown>[]>(
    () => [
      { accessorKey: "code", header: "الرمز" },
      {
        accessorKey: "name",
        header: "الحساب",
        cell: ({ row }) => (
          <div>
            <p
              className={cn(
                "font-medium",
                row.original.isUnmappedAccount && "text-destructive",
              )}
            >
              {row.original.name}
            </p>
            {row.original.systemRole && (
              <p className="text-2xs text-muted-foreground">
                {doubleEntryRoleLabel(row.original.systemRole)}
              </p>
            )}
          </div>
        ),
      },
      {
        id: "type",
        header: "النوع",
        accessorFn: (row) =>
          row.type ? (TYPE_LABEL[row.type] ?? row.type) : "غير مربوط",
      },
      {
        accessorKey: "openingDebit",
        header: "افتتاح مدين",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.openingDebit} />,
      },
      {
        accessorKey: "openingCredit",
        header: "افتتاح دائن",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.openingCredit} />,
      },
      {
        accessorKey: "periodDebit",
        header: "حركة مدين",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.periodDebit} />,
      },
      {
        accessorKey: "periodCredit",
        header: "حركة دائن",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.periodCredit} />,
      },
      {
        accessorKey: "closingDebit",
        header: "ختام مدين",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.closingDebit} />,
      },
      {
        accessorKey: "closingCredit",
        header: "ختام دائن",
        meta: { kind: "money" },
        cell: ({ row }) => <Money value={row.original.closingCredit} />,
      },
    ],
    [],
  );

  const kpis: KpiItem[] = report
    ? [
        {
          label: "مدين حركة الفترة",
          value: fmtAr(report.totals.periodDebit),
          tone: "info",
        },
        {
          label: "دائن حركة الفترة",
          value: fmtAr(report.totals.periodCredit),
          tone: "info",
        },
        {
          label: "تحقق الميزان",
          value: report.totals.isBalanced ? "متوازن" : "غير متوازن",
          tone: report.totals.isBalanced ? "positive" : "negative",
          hint: `فرق الختام ${fmtAr(report.totals.closingDifference)} د.ع`,
        },
        {
          label: "فجوات حتى الختام",
          value: report.unmappedCount,
          tone: report.unmappedCount === 0 ? "positive" : "negative",
          hint: `افتتاح ${report.openingUnmappedCount} · فترة ${report.periodUnmappedCount}`,
        },
      ]
    : [];

  const branchLabel =
    canChooseBranch && branchId
      ? (branches.data?.find((branch) => branch.id === Number(branchId))
          ?.name ?? String(branchId))
      : canChooseBranch
        ? "كل الشركة"
        : "الفرع المعيّن";

  function onExport() {
    if (!report) return;
    exportRows(report.rows, {
      filename: `ميزان-المراجعة-${period.from}-${period.to}`,
      title: "ميزان المراجعة — الدفتر المزدوج",
      meta: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
        { label: "وضع الدفتر", value: LEDGER_MODE_AR[report.mode] ?? report.mode },
        { label: "دورة الدفتر", value: report.cycleId ?? "غير مفعلة" },
        {
          label: "بداية تغطية الدورة",
          value: report.availableFrom ?? "لا توجد دورة مفعلة",
        },
        {
          label: "فجوات قبل الفترة",
          value: String(report.openingUnmappedCount),
        },
        {
          label: "فجوات داخل الفترة",
          value: String(report.periodUnmappedCount),
        },
      ],
      columns: [
        { key: "code", header: "رمز الحساب" },
        { key: "name", header: "اسم الحساب" },
        {
          key: "type",
          header: "النوع",
          map: (row) =>
            row.type ? (TYPE_LABEL[row.type] ?? row.type) : "غير مربوط",
        },
        {
          key: "openingDebit",
          header: "افتتاح مدين",
          money: true,
          map: (row) => D(row.openingDebit).toNumber(),
        },
        {
          key: "openingCredit",
          header: "افتتاح دائن",
          money: true,
          map: (row) => D(row.openingCredit).toNumber(),
        },
        {
          key: "periodDebit",
          header: "حركة مدين",
          money: true,
          map: (row) => D(row.periodDebit).toNumber(),
        },
        {
          key: "periodCredit",
          header: "حركة دائن",
          money: true,
          map: (row) => D(row.periodCredit).toNumber(),
        },
        {
          key: "closingDebit",
          header: "ختام مدين",
          money: true,
          map: (row) => D(row.closingDebit).toNumber(),
        },
        {
          key: "closingCredit",
          header: "ختام دائن",
          money: true,
          map: (row) => D(row.closingCredit).toNumber(),
        },
      ],
      totalsRow: {
        code: "الإجمالي",
        openingDebit: D(report.totals.openingDebit).toNumber(),
        openingCredit: D(report.totals.openingCredit).toNumber(),
        periodDebit: D(report.totals.periodDebit).toNumber(),
        periodCredit: D(report.totals.periodCredit).toNumber(),
        closingDebit: D(report.totals.closingDebit).toNumber(),
        closingCredit: D(report.totals.closingCredit).toNumber(),
      },
    });
  }

  function onPrint() {
    if (!report) return;
    const hasGaps =
      report.unmappedCount > 0 || report.unmappedAccountRoles.length > 0;
    const modeWarning =
      report.mode === "SHADOW"
        ? `للمطابقة فقط (وضع الظل منذ ${report.shadowStartedAt ?? "غير مسجّل"}) — الدفتر المعتمد ما زال المبسّط.`
        : report.mode === "OFF"
          ? "الدفتر المزدوج متوقف؛ لا يُعتمد هذا التقرير كميزان مراجعة حي."
          : null;
    const gapWarning = hasGaps
      ? `تنبيه: التقرير غير مكتمل للاعتماد — ${report.openingUnmappedCount} فجوة قبل الفترة تؤثر في موثوقية الافتتاح، و${report.periodUnmappedCount} فجوة داخل الفترة${
          report.unmappedAccountRoles.length > 0
            ? `، و${report.unmappedAccountRoles.length} دور محاسبي بلا حساب مربوط`
            : ""
        }.`
      : null;
    const incompleteNote =
      [modeWarning, gapWarning].filter(Boolean).join(" ") || undefined;
    const statusLabel =
      report.mode === "OFF"
        ? "غير معتمد (الدفتر متوقف)"
        : report.mode === "SHADOW"
          ? hasGaps
            ? `للمطابقة فقط — وضع الظل (فجوات: ${report.unmappedCount})`
            : "للمطابقة فقط (وضع الظل)"
          : hasGaps
            ? `غير مكتمل للاعتماد (فجوات: ${report.unmappedCount})`
            : "مكتمل (الدفتر الفعال)";
    printReportDoc({
      title: "ميزان المراجعة — الدفتر المزدوج",
      orientation: "landscape",
      note: incompleteNote,
      headerExtra: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
        { label: "وضع الدفتر", value: LEDGER_MODE_AR[report.mode] ?? report.mode },
        { label: "التوازن", value: report.totals.isBalanced ? "متوازن" : `فرق ${fmtAr(report.totals.closingDifference)} د.ع` },
        {
          label: "حالة الاكتمال",
          value: statusLabel,
        },
      ],
      columns: [
        { key: "code", label: "الرمز" },
        { key: "name", label: "الحساب" },
        { key: "type", label: "النوع" },
        { key: "openingDebit", label: "افتتاح مدين", align: "left" },
        { key: "openingCredit", label: "افتتاح دائن", align: "left" },
        { key: "periodDebit", label: "حركة مدين", align: "left" },
        { key: "periodCredit", label: "حركة دائن", align: "left" },
        { key: "closingDebit", label: "ختام مدين", align: "left" },
        { key: "closingCredit", label: "ختام دائن", align: "left" },
      ],
      rows: report.rows.map((row) => ({
        code: row.code,
        name: row.name,
        type: row.type ? (TYPE_LABEL[row.type] ?? row.type) : "غير مربوط",
        openingDebit: moneyCell(row.openingDebit),
        openingCredit: moneyCell(row.openingCredit),
        periodDebit: moneyCell(row.periodDebit),
        periodCredit: moneyCell(row.periodCredit),
        closingDebit: moneyCell(row.closingDebit),
        closingCredit: moneyCell(row.closingCredit),
      })),
      summary: [
        { label: "افتتاح مدين / دائن", value: `${fmtAr(report.totals.openingDebit)} / ${fmtAr(report.totals.openingCredit)}` },
        { label: "حركة مدين", value: fmtAr(report.totals.periodDebit) },
        { label: "حركة دائن", value: fmtAr(report.totals.periodCredit) },
        { label: "ختام مدين", value: fmtAr(report.totals.closingDebit), large: true, bold: true },
        { label: "ختام دائن", value: fmtAr(report.totals.closingCredit) },
      ],
    });
  }

  return (
    <ReportShell
      title="ميزان المراجعة"
      description="أرصدة الافتتاح والحركة والختام المستخرجة من القيود المزدوجة."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!report}
      printDisabled={!report || q.isLoading || q.isError}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <PeriodFilter
            value={period}
            onChange={(next) =>
              setPeriod(clampDoubleEntryReportPeriod(next, availableFrom))
            }
          />
          {canChooseBranch && (
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              الفرع
              <AppSelect
                className="h-9"
                value={String(branchId)}
                onValueChange={(next) =>
                  setBranchId(
                    next ? Number(next) : "",
                  )
                }
              >
                <option value="">كل الشركة</option>
                {branches.data?.map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.name}
                  </option>
                ))}
              </AppSelect>
            </label>
          )}
        </div>
      }
    >
      {q.isError ? (
        <ErrorState
          message="تعذّر تحميل ميزان المراجعة."
          onRetry={() => void q.refetch()}
        />
      ) : (
        <div className="space-y-2.5">
          {report && <LedgerModeNotice report={report} availableFrom={availableFrom} />}
          {report &&
            (report.unmappedCount > 0 ||
              report.unmappedAccountRoles.length > 0) && (
              <div className="flex items-start gap-2 rounded-md border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] px-3 py-1.5 text-xs text-[var(--sem-neg)]">
                <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <p>
                  التقرير غير مكتمل للاعتماد: {report.openingUnmappedCount} فجوة
                  قبل الفترة تؤثر في موثوقية الافتتاح، و
                  {report.periodUnmappedCount} فجوة داخل الفترة
                  {report.unmappedAccountRoles.length > 0 &&
                    `، و${report.unmappedAccountRoles.length} دور محاسبي بلا حساب مربوط`}
                  .
                </p>
              </div>
            )}
          <Card>
            <CardContent className="p-3">
              <DataTable
                columns={columns}
                data={report?.rows ?? []}
                loading={q.isLoading}
                searchable
                searchPlaceholder="بحث برمز الحساب أو اسمه…"
                emptyText="لا توجد قيود مزدوجة ضمن هذه الفترة."
                pageSize={Infinity}
                viewKey="double-entry-trial-balance"
                getRowClassName={(row) =>
                  row.isUnmappedAccount ? "bg-[var(--sem-neg-bg)]" : undefined
                }
              />
            </CardContent>
          </Card>
          {report && <TotalsStrip report={report} />}
        </div>
      )}
    </ReportShell>
  );
}

function Money({ value }: { value: string }) {
  return (
    <span className="block tabular-nums" dir="ltr">
      {moneyCell(value)}
    </span>
  );
}

function TotalsStrip({ report }: { report: Report }) {
  const cells = [
    ["افتتاح مدين", report.totals.openingDebit],
    ["افتتاح دائن", report.totals.openingCredit],
    ["حركة مدين", report.totals.periodDebit],
    ["حركة دائن", report.totals.periodCredit],
    ["ختام مدين", report.totals.closingDebit],
    ["ختام دائن", report.totals.closingCredit],
  ] as const;
  return (
    <div
      className={cn(
        "grid grid-cols-2 overflow-hidden rounded-md border text-sm sm:grid-cols-3 lg:grid-cols-6",
        report.totals.isBalanced
          ? "border-[var(--sem-pos)]"
          : "border-[var(--sem-neg)]",
      )}
    >
      {cells.map(([label, value]) => (
        <div
          key={label}
          className="border-b border-s last:border-0 p-3 sm:border-b-0"
        >
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className="font-bold tabular-nums" dir="ltr">
            {fmtAr(value)}
          </p>
        </div>
      ))}
    </div>
  );
}
