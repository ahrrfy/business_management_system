// تقرير «النقد خارج وردية الكاشير» — يَفصل دلالياً (تدقيق ١٧/٦):
//  - الخزينة الإدارية (TREASURY): معاملات admin/manager بـcashBucket='TREASURY' (متوقَّعة، مشروعة).
//  - نقد يتيم حقيقي (TRUE_ORPHAN): سجلات تاريخية قبل cashBucket (NULL) أو خَلل كاشير بـnull-shift.
// كلاهما خارج Z-report. تَسوية درج الكاشير تَبقى دقيقة، والمعاملات الإدارية تَدخل تَسوية شهرية مستقلّة.
import { useMemo, useState, type ReactNode } from "react";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { AlertTriangle, Building2 } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, DEFAULT_PERIOD, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent } from "@/components/ui/card";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtAr, formatIqd } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { selectCls } from "@/lib/ui/formStyles";
import { CASH_RECEIPT_SOURCE_LABEL_AR } from "@shared/cashReceiptSourceDocument";
import { VOUCHER_DIRECTION_LABELS, VOUCHER_PARTY_TYPE_LABELS } from "@shared/terms";
import { ROLE_LABEL } from "@/lib/roles";

type CO = RouterOutputs["reports"]["cashOrphans"];
type OrphanRow = CO["rows"][number];
type Tab = "all" | "TREASURY" | "TRUE_ORPHAN";

// ⚠️ `DIR_LABEL` و`PARTY_LABEL` يبقيان محلّيَّين عن **قياسٍ لا عن إهمال**: القاموسان نفسُهما
// مكرّران حرفياً في [Vouchers.tsx:81](Vouchers.tsx#L81) و[:83](Vouchers.tsx#L83) باسمَي
// `TYPE_LABEL` و`PARTY_LABEL`، وفيهما انحرافٌ قائم (`OTHER` هناك «أخرى» وهنا «متفرّق»).
// ⇒ توحيدُهما قرارُ لفظٍ يمسّ شاشةً لا تملكها هذه الشريحة؛ رفعُه إلى `shared/` بلا كنس
// مستهلكيه يُنتج مصدرَين اثنين بدل واحد — وهو العطبُ عينُه بثوبٍ أنظف.
const DIR_LABEL: Record<string, string> = VOUCHER_DIRECTION_LABELS;
const PARTY_LABEL: Record<string, string> = VOUCHER_PARTY_TYPE_LABELS;

const NOTE =
  "تبويب «الخزينة الإدارية» يشمل حركات المدير أو المسؤول المودعة في الخزينة مباشرة وتدخل في التسوية الشهرية للخزينة. " +
  "تبويب «النقد اليتيم الحقيقي» يشمل حركات تاريخية غير مربوطة بوردية وتستلزم قيد تسوية يدوي. " +
  "كلتا الفئتين خارج تقرير إغلاق الوردية.";


/** رقم المستند المعروض — نفس الاشتقاق المستعمَل في الطباعة كي لا ينجرف العرض عن المستند. */
function docLabel(r: OrphanRow): string {
  return r.voucherNumber ?? (r.sourceId != null ? `#${r.sourceId}` : `R#${r.receiptId}`);
}

function ymdOf(d: Date | string): string {
  if (typeof d === "string") return d.slice(0, 10);
  return new Date(d).toISOString().slice(0, 10);
}

export default function CashOrphanReport() {
  const [period, setPeriod] = useState<PeriodValue>(DEFAULT_PERIOD);
  const [branchId, setBranchId] = useState<number | "">("");
  const [tab, setTab] = useState<Tab>("all");
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();

  const q = trpc.reports.cashOrphans.useQuery({
    from: period.from,
    to: period.to,
    branchId: resolveScopedBranchFilter(me.data, branchId),
    category: tab === "all" ? undefined : (tab as "TREASURY" | "TRUE_ORPHAN"),
  });
  const co: CO | undefined = q.data;

  const kpis: KpiItem[] = co
    ? [
        { label: "الخزينة الإدارية (مشروع)", value: String(co.countTreasury), tone: "info" },
        { label: "صافي خزينة إدارية", value: fmtAr(co.netTreasury), tone: "info" },
        { label: "نقد يتيم حقيقي (فحص)", value: String(co.countTrueOrphan), tone: co.countTrueOrphan > 0 ? "warning" : "info" },
        { label: "صافي يتيم حقيقي", value: fmtAr(co.netTrueOrphan), tone: co.countTrueOrphan > 0 ? "warning" : "info" },
      ]
    : [];

  /*
   * الأعمدة تُبنى داخل المكوّن لأنّ ذيل الإجماليات يقرأ مجاميع الخادم (co) — والذيل
   * يُصيَّر في <tfoot> عبر `footer` على العمود، فلا صفَّ إجمالياتٍ داخل <tbody>.
   */
  const columns = useMemo<ColumnDef<OrphanRow, unknown>[]>(
    () => [
      {
        id: "createdAt",
        header: "التاريخ",
        accessorFn: (r) => fmtDate(r.createdAt),
        meta: { kind: "date" },
        cell: ({ row }) => fmtDate(row.original.createdAt),
        footer: () => <span className="font-bold">الإجمالي ({co ? co.count : 0} معاملة)</span>,
      },
      {
        id: "branch",
        header: "الفرع",
        accessorFn: (r) => r.branchName ?? "—",
        cell: ({ row }) => row.original.branchName ?? "—",
      },
      {
        id: "category",
        header: "الفئة",
        // التسمية المعروضة لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
        accessorFn: (r) => (r.category === "TREASURY" ? "خزينة" : "يتيم"),
        meta: { kind: "status" },
        cell: ({ row }) => (
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${row.original.category === "TREASURY" ? "badge-status-pending" : "badge-stock-low"}`}>
            {row.original.category === "TREASURY" ? <><Building2 aria-hidden className="size-3.5" />خزينة</> : <><AlertTriangle aria-hidden className="size-3.5" />يتيم</>}
          </span>
        ),
      },
      {
        id: "source",
        header: "النوع",
        accessorFn: (r) => CASH_RECEIPT_SOURCE_LABEL_AR[r.source] ?? r.source,
        meta: { kind: "status" },
        cell: ({ row }) => (
          <span className="inline-block rounded-full px-2 py-0.5 text-xs badge-status-cancelled">
            {CASH_RECEIPT_SOURCE_LABEL_AR[row.original.source] ?? row.original.source}
          </span>
        ),
      },
      {
        id: "doc",
        header: "المستند",
        accessorFn: (r) => docLabel(r),
        meta: { kind: "code" },
        cell: ({ row }) => docLabel(row.original),
      },
      {
        id: "direction",
        header: "الاتجاه",
        accessorFn: (r) => DIR_LABEL[r.direction] ?? r.direction,
        meta: { kind: "status" },
        cell: ({ row }) => (
          <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${row.original.direction === "IN" ? "badge-status-active" : "badge-stock-out"}`}>
            {DIR_LABEL[row.original.direction] ?? row.original.direction}
          </span>
        ),
      },
      {
        id: "amount",
        header: "المبلغ",
        accessorFn: (r) => fmtAr(r.amount),
        meta: { kind: "money" },
        cell: ({ row }) => (
          <span className={row.original.direction === "IN" ? "text-money-positive" : "text-money-negative"}>
            {fmtAr(row.original.amount)}
          </span>
        ),
        footer: () =>
          co ? (
            <span className="inline-flex flex-col items-end font-bold">
              <span>خزينة: {fmtAr(co.netTreasury)}</span>
              <span>يتيم: {fmtAr(co.netTrueOrphan)}</span>
            </span>
          ) : null,
      },
      {
        id: "description",
        header: "الوصف",
        accessorFn: (r) => r.description ?? "—",
        meta: { width: "wide" },
        cell: ({ row }) => (
          <span className="block max-w-xs truncate text-xs" title={row.original.description ?? ""}>
            {row.original.description ?? "—"}
          </span>
        ),
      },
      {
        id: "createdBy",
        header: "أنشأها",
        accessorFn: (r) => r.createdByName ?? "—",
        meta: { width: "actor" },
        cell: ({ row }) => <span className="text-xs">{row.original.createdByName ?? "—"}</span>,
      },
      {
        id: "role",
        header: "الدور",
        // ⚠️ `ROLE_LABEL` من `@/lib/roles` **خريطةُ نصوص** لا كائنات: هي مصدرُ التسمية الذي
        // يقرأ منه بقيّة النظام، وبه انتهى عرضُ سبعة أدوارٍ بـ«—» أو بمفتاحها الإنجليزيّ.
        // فالشارةُ تأخذ لوناً محايداً موحَّداً بدل لونٍ لكلّ دور.
        accessorFn: (r) => (r.createdByRole ? ROLE_LABEL[r.createdByRole] ?? r.createdByRole : "—"),
        meta: { kind: "status" },
        cell: ({ row }) => {
          const roleLabel = row.original.createdByRole
            ? ROLE_LABEL[row.original.createdByRole] ?? row.original.createdByRole
            : null;
          return roleLabel ? (
            <span className="inline-block rounded-full px-2 py-0.5 text-xs badge-status-neutral">{roleLabel}</span>
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          );
        },
      },
    ],
    [co],
  );

  /** رسالة الفراغ تتبع التبويب — «لا يتيم» خبرٌ سار لا نقصُ بيانات. */
  const emptyMessage = (
    <span className="text-money-positive">
      {tab === "TRUE_ORPHAN"
        ? "ممتاز — لا نقد يتيم حقيقي في هذه الفترة. تَسوية الصندوق متّسقة."
        : tab === "TREASURY"
          ? "لا معاملات خزينة إدارية في هذه الفترة."
          : "لا معاملات خارج وردية الكاشير."}
    </span>
  );

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  function onExport() {
    if (!co) return;
    exportRows(co.rows, {
      filename: `نقد-خارج-الوردية-${tab}-${period.from}-${period.to}`,
      title: "النقد خارج وردية الكاشير",
      meta: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
      ],
      columns: [
        { key: "createdAt", header: "التاريخ", map: (r) => ymdOf(r.createdAt) },
        { key: "branchName", header: "الفرع", map: (r) => r.branchName ?? "" },
        { key: "category", header: "الفئة", map: (r) => (r.category === "TREASURY" ? "خزينة إدارية" : "يتيم حقيقي") },
        { key: "cashBucket", header: "مكان النقد", map: (r) => (r.cashBucket === "DRAWER" ? "درج" : r.cashBucket === "TREASURY" ? "خزينة" : "") },
        { key: "source", header: "النوع", map: (r) => CASH_RECEIPT_SOURCE_LABEL_AR[r.source] ?? r.source },
        { key: "sourceId", header: "رقم المستند", map: (r) => r.sourceId ?? r.receiptId },
        { key: "voucherNumber", header: "رقم السند", map: (r) => r.voucherNumber ?? "" },
        { key: "direction", header: "الاتجاه", map: (r) => DIR_LABEL[r.direction] ?? r.direction },
        { key: "amount", header: "المبلغ", map: (r) => Number(r.amount) },
        { key: "partyType", header: "نوع الطرف", map: (r) => (r.partyType ? PARTY_LABEL[r.partyType] ?? r.partyType : "") },
        { key: "description", header: "الوصف", map: (r) => r.description ?? "" },
        { key: "createdByName", header: "أنشأها", map: (r) => r.createdByName ?? "" },
        { key: "createdByRole", header: "الدور", map: (r) => (r.createdByRole ? ROLE_LABEL[r.createdByRole] ?? r.createdByRole : "") },
      ],
    });
  }

  function onPrint() {
    if (!co) return;
    printReportDoc({
      title: tab === "all" ? "النقد خارج الوردية — كامل" : tab === "TREASURY" ? "الخزينة الإدارية" : "نقد يتيم حقيقي (فحص)",
      headerExtra: [
        { label: "الفترة", value: `${period.from} — ${period.to}` },
        { label: "الفرع", value: branchLabel },
        { label: "العدد", value: String(co.count) },
      ],
      note: NOTE,
      columns: [
        { key: "createdAt", label: "التاريخ" },
        { key: "branch", label: "الفرع" },
        { key: "category", label: "الفئة" },
        { key: "source", label: "النوع" },
        { key: "doc", label: "المستند" },
        { key: "direction", label: "الاتجاه" },
        { key: "amount", label: "المبلغ", align: "left" },
        { key: "description", label: "الوصف" },
        { key: "createdBy", label: "أنشأها" },
      ],
      rows: co.rows.map((r) => ({
        createdAt: fmtDate(r.createdAt),
        branch: r.branchName ?? "—",
        category: r.category === "TREASURY" ? "خزينة" : "يتيم",
        source: CASH_RECEIPT_SOURCE_LABEL_AR[r.source] ?? r.source,
        doc: r.voucherNumber ?? (r.sourceId != null ? `#${r.sourceId}` : `R#${r.receiptId}`),
        direction: DIR_LABEL[r.direction] ?? r.direction,
        amount: fmtAr(r.amount),
        description: r.description ?? "",
        createdBy: r.createdByName ? `${r.createdByName}${r.createdByRole ? ` (${ROLE_LABEL[r.createdByRole] ?? r.createdByRole})` : ""}` : "—",
      })),
      showIndex: true,
      summary: [
        { label: "خزينة إدارية", value: formatIqd(co.netTreasury), bold: true },
        { label: "يتيم حقيقي", value: formatIqd(co.netTrueOrphan), bold: true },
        { label: "الإجمالي", value: formatIqd(co.net), large: true, bold: true },
      ],
    });
  }

  return (
    <ReportShell
      title="النقد خارج وردية الكاشير — سجلّ إداري + يتيم تاريخي"
      description="معاملات نقدية غير مربوطة بوردية: خزينة إدارية مشروعة ونقد يتيم يستلزم التسوية."
      note={NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!co || co.rows.length === 0}
      printDisabled={!co || co.rows.length === 0}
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
      {/* تبويبات الفئات */}
      <div
        role="tablist"
        aria-label="تصنيف الحركات النقدية غير المربوطة"
        onKeyDown={(e) => {
          const keys: Tab[] = ["all", "TREASURY", "TRUE_ORPHAN"];
          const idx = keys.indexOf(tab);
          const nextIdx =
            e.key === "ArrowLeft"
              ? (idx + 1) % keys.length
              : e.key === "ArrowRight"
                ? (idx - 1 + keys.length) % keys.length
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? keys.length - 1
                    : -1;
          if (nextIdx >= 0) {
            e.preventDefault();
            setTab(keys[nextIdx]);
            const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            btns[nextIdx]?.focus();
          }
        }}
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {([
          { key: "all" as Tab, label: "الكلّ" as ReactNode },
          { key: "TREASURY" as Tab, label: (<span className="inline-flex items-center gap-1"><Building2 aria-hidden className="size-3.5" />خزينة إدارية</span>) as ReactNode },
          { key: "TRUE_ORPHAN" as Tab, label: (<span className="inline-flex items-center gap-1"><AlertTriangle aria-hidden className="size-3.5" />يتيم حقيقي</span>) as ReactNode },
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
          <DataTable<OrphanRow>
            columns={columns}
            data={co?.rows ?? []}
            loading={q.isLoading}
            errorState={{ isError: q.isError, message: "تعذّر تحميل التقرير.", onRetry: () => void q.refetch() }}
            /*
             * ⛔ لا بحثَ محلّيّ هنا: الخادم يقتطع الصفوف عند سقفٍ (LIMIT، افتراضه ١٠٠٠) فبحثٌ
             * فوق المحمَّل وحده يقول «لا نتائج» عن صفٍّ موجودٍ خلف السقف. وأسوأ: ذيلُ الإجماليات
             * أدناه مجاميعُ الخادم على **كامل** المحمَّل، فيتناقض مع الصفوف حين يُصفّيها بحثٌ
             * محلّيّ. الفلترة هنا خادمية وحدها (الفترة · الفرع · التبويب).
             */
            searchable={false}
            /* تبويب الفئة فلترٌ خارج الجدول — بلا هذا تُعلَن «لا صفوف بعد» بينما الصفوف محجوبةٌ بالتبويب. */
            externalFiltersActive={tab !== "all"}
            /*
             * تلوينُ الصفّ على **الخلايا** لا على `<tr>`: زِبرةُ `DataTable` تُصدَّر
             * `odd:bg-…`/`even:bg-…` أي `&:nth-child(odd)` بنوعيّةٍ (0,2,0) تغلب أيّ
             * `bg-…` عاريةٍ (0,1,0) في نفس العنصر ⇒ لونُ الفئة يموت صامتاً. والتمييزُ
             * بين «خزينة» و«يتيم» هو رسالةُ هذا التقرير كلّها، فلا يُترَك للصدفة.
             */
            getRowClassName={(r) =>
              r.category === "TREASURY"
                ? "[&>td]:bg-[var(--sem-info-bg)]"
                : "[&>td]:bg-[var(--sem-warn-bg)]/40"
            }
            emptyState={emptyMessage}
            emptyFilteredState={emptyMessage}
          />
        </CardContent>
      </Card>
    </ReportShell>
  );
}
