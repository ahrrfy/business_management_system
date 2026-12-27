// التعرّض الائتماني للعملاء — من أعطيه آجلاً؟ من أوقف عنه؟ من يحتاج اتصال تحصيل؟
// رصيد/متأخّر/آخر دفعة/أيام تأخّر/أعلى فاتورة/حدّ ائتمان + تصنيف خطر (عالٍ/متوسّط/منخفض).
// أزرار الصفّ: كشف الحساب · تذكير واتساب (صفري التكلفة). عرض + تصدير Excel + طباعة A4 (ReportShell).
import { useMemo, useState } from "react";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { AppSelect } from "@/components/ui/AppSelect";
import { Link } from "wouter";
import { MessageCircle, FileText } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";


import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { openWhatsApp } from "@/lib/whatsapp";
import { RowActions } from "@/components/list";
import { D, fmtAr, formatIqd } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";

type Row = RouterOutputs["reports"]["creditExposure"]["rows"][number];
type RiskFilter = "all" | "high" | "medium" | "low";

const RISK_LABEL: Record<string, string> = { high: "عالٍ", medium: "متوسّط", low: "منخفض" };
const RISK_CLS: Record<string, string> = {
  high: "badge-stock-out",
  medium: "badge-stock-low",
  low: "bg-muted text-muted-foreground",
};

const NOTE =
  "يُشتق الرصيد من الفواتير غير المسددة والرصيد الافتتاحي؛ الخطر العالي عند تجاوز السقف أو ذمم +90 يوماً، والمتوسط عند 61–90 يوماً أو استهلاك يتجاوز 80٪.";

function fmtDay(d: string | null): string {
  if (!d) return "—";
  return fmtDate(new Date(`${d}T00:00:00`));
}

export default function CreditExposureReport() {
  const [branchId, setBranchId] = useState<string>("");
  const [risk, setRisk] = useState<RiskFilter>("all");
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const effectiveBranchId = resolveScopedBranchFilter(me.data, branchId);
  const q = trpc.reports.creditExposure.useQuery(
    { branchId: effectiveBranchId },
    { staleTime: 60_000 },
  );

  const allRows = q.data?.rows ?? [];
  const summary = q.data?.summary;
  const rows = useMemo(() => (risk === "all" ? allRows : allRows.filter((r) => r.risk === risk)), [allRows, risk]);
  const filteredTotals = useMemo(() => {
    let totalExposure = D(0);
    let totalOverdue = D(0);
    let overLimitAmount = D(0);
    let overLimitCount = 0;
    let highRiskCount = 0;
    for (const r of rows) {
      const bal = D(r.currentBalance || 0);
      if (bal.gt(0)) totalExposure = totalExposure.plus(bal);
      totalOverdue = totalOverdue.plus(D(r.overdueAmount || 0));
      if (r.overLimit) {
        overLimitCount += 1;
        overLimitAmount = overLimitAmount.plus(D(r.overLimitAmount || 0));
      }
      if (r.risk === "high") highRiskCount += 1;
    }
    return {
      customers: rows.length,
      totalExposure: totalExposure.toFixed(2),
      totalOverdue: totalOverdue.toFixed(2),
      overLimitCount,
      overLimitAmount: overLimitAmount.toFixed(2),
      highRiskCount,
    };
  }, [rows]);

  const kpis: KpiItem[] = summary
    ? [
        { label: "إجمالي التعرض", value: formatIqd(filteredTotals.totalExposure), tone: "info" },
        { label: "عالي الخطورة", value: fmtAr(filteredTotals.highRiskCount), tone: "negative", hint: "عميل" },
        { label: "تجاوزوا الحد", value: fmtAr(filteredTotals.overLimitCount), tone: "warning", hint: formatIqd(filteredTotals.overLimitAmount) },
        { label: "إجمالي المتأخر (+30 يوم)", value: formatIqd(filteredTotals.totalOverdue), tone: "negative" },
      ]
    : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  function reminderMessage(r: Row): string {
    return [
      `مرحباً ${r.customerName}،`,
      `نذكّركم بأنّ رصيدكم المستحقّ للمكتبة العربية للطباعة والقرطاسية (لنا عليكم) هو ${formatIqd(r.currentBalance)}.`,
      r.overdueAmount && Number(r.overdueAmount) > 0 ? `منه متأخّر: ${formatIqd(r.overdueAmount)}.` : "",
      "نرجو ترتيب السداد في أقرب وقت ممكن. شكراً لتعاونكم.",
    ].filter(Boolean).join("\n");
  }

  function onExport() {
    exportRows(rows, {
      filename: `التعرّض-الائتماني${branchId ? `-${branchLabel}` : ""}`,
      title: "التعرّض الائتماني للعملاء",
      meta: [
        { label: "الفرع", value: branchLabel },
        { label: "الخطر", value: risk === "all" ? "الكل" : RISK_LABEL[risk] },
        { label: "تاريخ الإصدار", value: fmtDate(new Date()) },
      ],
      columns: [
        { key: "customerName", header: "العميل" },
        { key: "risk", header: "الخطر", map: (r) => RISK_LABEL[r.risk] ?? r.risk },
        { key: "currentBalance", header: "الرصيد", money: true, map: (r) => Number(r.currentBalance) },
        { key: "overdueAmount", header: "المتأخّر", money: true, map: (r) => Number(r.overdueAmount) },
        { key: "daysOverdue", header: "أيام التأخّر", map: (r) => r.daysOverdue },
        { key: "highestUnpaid", header: "أعلى فاتورة", money: true, map: (r) => Number(r.highestUnpaid) },
        { key: "creditLimit", header: "حدّ الائتمان", money: true, map: (r) => (r.creditLimit == null ? "" : Number(r.creditLimit)) },
        { key: "availableCredit", header: "المتاح", money: true, map: (r) => (r.availableCredit == null ? "" : Number(r.availableCredit)) },
        { key: "lastPaymentDate", header: "آخر دفعة", map: (r) => r.lastPaymentDate ?? "" },
        { key: "phone", header: "الهاتف", map: (r) => r.phone ?? "" },
      ],
      totalsRow: summary
        ? {
            customerName: "الإجمالي",
            currentBalance: Number(filteredTotals.totalExposure),
            overdueAmount: Number(filteredTotals.totalOverdue),
          }
        : undefined,
    });
  }

  function onPrint() {
    printReportDoc({
      title: "التعرّض الائتماني للعملاء",
      note: NOTE,
      headerExtra: [
        { label: "الفرع", value: branchLabel },
        { label: "الخطر", value: risk === "all" ? "الكل" : RISK_LABEL[risk] },
        { label: "كما في", value: fmtDate(new Date()) },
      ],
      columns: [
        { key: "customer", label: "العميل" },
        { key: "risk", label: "الخطر" },
        { key: "balance", label: "الرصيد", align: "left" },
        { key: "overdue", label: "المتأخّر", align: "left" },
        { key: "days", label: "أيام", align: "left" },
        { key: "highest", label: "أعلى فاتورة", align: "left" },
        { key: "limit", label: "الحدّ", align: "left" },
        { key: "lastPay", label: "آخر دفعة" },
      ],
      rows: rows.map((r) => ({
        customer: r.customerName,
        risk: RISK_LABEL[r.risk] ?? r.risk,
        balance: fmtAr(r.currentBalance),
        overdue: fmtAr(r.overdueAmount),
        days: r.daysOverdue > 0 ? fmtAr(r.daysOverdue) : "—",
        highest: fmtAr(r.highestUnpaid),
        limit: r.creditLimit == null ? "—" : fmtAr(r.creditLimit),
        lastPay: fmtDay(r.lastPaymentDate),
      })),
      summary: summary
        ? [
            { label: "عدد العملاء", value: fmtAr(filteredTotals.customers) },
            { label: "إجمالي المتأخر", value: formatIqd(filteredTotals.totalOverdue) },
            { label: "إجمالي التعرض", value: formatIqd(filteredTotals.totalExposure), large: true, bold: true },
          ]
        : undefined,
    });
  }
  /** أعمدة تعرّض الائتمان — «الخطر» شارةٌ لا لونٌ وحده (§color-not-only). */
  const exposureColumns = useMemo<ColumnDef<(typeof rows)[number], unknown>[]>(() => [
    {
      id: "customerName", header: "العميل",
      accessorFn: (r) => r.customerName,
      cell: ({ row }) => <span className="font-medium">{row.original.customerName}</span>,
      meta: { kind: "text", wrap: true },
    },
    {
      id: "risk", header: "الخطر",
      accessorFn: (r) => RISK_LABEL[r.risk] ?? r.risk,
      cell: ({ row }) => (
        <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${RISK_CLS[row.original.risk] ?? "bg-muted"}`}>
          {RISK_LABEL[row.original.risk] ?? row.original.risk}
        </span>
      ),
      meta: { kind: "status" },
    },
    { id: "currentBalance", header: "الرصيد", accessorFn: (r) => Number(r.currentBalance), cell: ({ row }) => fmtAr(row.original.currentBalance), meta: { kind: "money" } },
    {
      id: "overdueAmount", header: "المتأخّر",
      accessorFn: (r) => Number(r.overdueAmount),
      cell: ({ row }) => <span className="text-money-negative">{Number(row.original.overdueAmount) > 0 ? fmtAr(row.original.overdueAmount) : "—"}</span>,
      meta: { kind: "money" },
    },
    {
      id: "daysOverdue", header: "أيام التأخّر",
      accessorFn: (r) => Number(r.daysOverdue),
      cell: ({ row }) => row.original.daysOverdue > 0 ? fmtAr(row.original.daysOverdue) : "—",
      meta: { kind: "number" },
    },
    {
      id: "highestUnpaid", header: "أعلى فاتورة",
      accessorFn: (r) => Number(r.highestUnpaid),
      cell: ({ row }) => <span className="text-muted-foreground">{fmtAr(row.original.highestUnpaid)}</span>,
      meta: { kind: "money" },
    },
    {
      id: "creditLimit", header: "حدّ الائتمان",
      accessorFn: (r) => (r.creditLimit == null ? -1 : Number(r.creditLimit)),
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.creditLimit == null ? "—" : fmtAr(row.original.creditLimit)}</span>,
      meta: { kind: "money" },
    },
    {
      id: "lastPaymentDate", header: "آخر دفعة",
      accessorFn: (r) => String(r.lastPaymentDate ?? ""),
      cell: ({ row }) => <span className="text-muted-foreground">{fmtDay(row.original.lastPaymentDate)}</span>,
      meta: { kind: "date" },
    },
    {
      id: "actions", header: "إجراء",
      cell: ({ row }) => {
        const r = row.original;
        return (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "statement", kind: "view", label: "كشف الحساب", icon: FileText,
                href: `/customers-statement?id=${r.customerId}`,
                gate: { module: "crm", level: "READ" },
              },
              {
                key: "whatsapp", kind: "other", label: "تذكير واتساب", icon: MessageCircle,
                hidden: !r.phone,
                onSelect: () => r.phone && openWhatsApp(r.phone, reminderMessage(r)),
                gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" },
              },
            ]}
          />
        );
      },
      meta: { kind: "actions" },
    },
  ], []);

  return (
    <ReportShell
      title="التعرّض الائتماني للعملاء"
      description="أرصدة العملاء ومخاطر التحصيل — من يحتاج متابعة أو إيقاف بيع آجل."
      note={NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!rows.length}
      printDisabled={!rows.length}
      filters={
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={branchId}
              onValueChange={setBranchId}
              allOptionLabel="الكل"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="credit-exposure-risk" className="text-2xs text-muted-foreground">مستوى الخطر</label>
            <AppSelect id="credit-exposure-risk" aria-label="مستوى الخطر" className="h-9" value={risk} onValueChange={(value) => setRisk(value as RiskFilter)}>
              <option value="all">الكل</option>
              <option value="high">عالٍ</option>
              <option value="medium">متوسّط</option>
              <option value="low">منخفض</option>
            </AppSelect>
          </div>
        </div>
      }
    >
      <Card>
        <CardContent className="p-0">
          <DataTable
            columns={exposureColumns}
            data={rows}
            loading={q.isLoading}
            searchable={false}
            errorState={{ isError: q.isError, message: "تعذّر تحميل التقرير.", onRetry: () => void q.refetch() }}
            emptyText="لا عملاء مدينون في هذا النطاق."
          />
        </CardContent>
      </Card>
    </ReportShell>
  );
}
