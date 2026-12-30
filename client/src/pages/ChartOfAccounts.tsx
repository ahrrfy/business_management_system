import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import type { ColumnDef } from "@tanstack/react-table";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { normalizeSearchText } from "@shared/searchNormalize";
import { doubleEntryRoleLabel } from "@/lib/doubleEntryRoleLabels";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { Button } from "@/components/ui/button";
import { Printer } from "lucide-react";

const EXTRA_SYSTEM_ROLE_LABELS: Record<string, string> = {
  ACCOUNTS_RECEIVABLE: "ذمم الزبائن",
  ACCOUNTS_PAYABLE: "ذمم المجهزين",
  CASH_IN_TRANSIT: "نقد بالطريق",
  OPERATING_EXPENSE: "مصروفات تشغيلية",
  EMPLOYEE_ADVANCES: "سلف الموظفين",
  GRNI: "وصولات استلام مخزني غير مفوترة",
  CASH_PURCHASE_CLEARING: "تسوية مشتريات نقدية",
  SALES_RETURNS: "مردودات المبيعات",
  SALES_DISCOUNTS: "خصومات المبيعات",
};

function formatSystemRoleAr(role: string | null | undefined): string {
  if (!role) return "";
  return EXTRA_SYSTEM_ROLE_LABELS[role] ?? doubleEntryRoleLabel(role);
}

/**
 * شجرة الحسابات (P0، الدفتر المزدوج) — عرضٌ للقراءة فقط في هذه المرحلة. الحسابات بياناتٌ مرجعية تُبذَر
 * بالهجرة، وكلٌّ منها مربوطٌ بالمفهوم القائم في النظام عبر «الدور النظاميّ» (systemRole) — أساسُ محرّك
 * القيود لاحقاً. لا كتابة/قيود بعد (الدفتر المزدوج يُبنى مرحلةً مرحلة).
 */
// توكنز دلالية (ثيم-آواره تلقائياً، لا ألوان خام — يمرّ حارس check:colors):
// أصول/إيراد = موجب، مصروف = سالب، التزام = تحذير، حقوق ملكية = معلومة.
const TYPE_TONE: Record<string, string> = {
  ASSET: "text-money-positive",
  LIABILITY: "text-[var(--sem-warn)]",
  EQUITY: "text-[var(--sem-info)]",
  REVENUE: "text-money-positive",
  EXPENSE: "text-money-negative",
};

/** صفُّ الحساب — مشتقٌّ من عقد `accounts.tree` فلا ينجرف عن الخادم. */
type AccountRow = RouterOutputs["accounts"]["tree"][number]["rows"][number];

const accountColumns: ColumnDef<AccountRow, unknown>[] = [
  { id: "code", header: "الرمز", accessorFn: (r) => r.code, enableSorting: false, meta: { kind: "code", width: "id" }, cell: ({ row }) => row.original.code },
  {
    id: "name",
    enableSorting: false,
    header: "اسم الحساب",
    accessorFn: (r) => r.name,
    meta: { width: "wide" },
    // الإزاحة تُبقي التسلسل الهرميّ مقروءاً: الرؤوس الخمسة بلا إزاحة وأبناؤها مُزاحون.
    cell: ({ row }) => <span className={row.original.parentId == null ? "" : "ps-6 inline-block"}>{row.original.name}</span>,
  },
  {
    id: "systemRole",
    enableSorting: false,
    header: "الربط المحاسبي التلقائي",
    accessorFn: (r) => formatSystemRoleAr(r.systemRole),
    cell: ({ row }) =>
      row.original.systemRole ? (
        <span className="inline-block rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {formatSystemRoleAr(row.original.systemRole)}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      ),
  },
];

export default function ChartOfAccounts() {
  const [search, setSearch] = useState("");
  const tree = trpc.accounts.tree.useQuery();
  const groups = tree.data ?? [];

  const filteredGroups = useMemo(() => {
    const nq = normalizeSearchText(search);
    if (!nq) return groups;
    return groups
      .map((g) => ({
        ...g,
        rows: g.rows.filter((r) =>
          normalizeSearchText(`${r.code} ${r.name} ${r.systemRole ?? ""} ${formatSystemRoleAr(r.systemRole)}`).includes(nq),
        ),
      }))
      .filter((g) => g.rows.length > 0);
  }, [groups, search]);

  return (
    <div className="space-y-4">
      <PageHeader
        title="شجرة الحسابات"
        description="دليل الحسابات المعتمد للدفتر المزدوج وربط كل حساب بموضعه التشغيلي في النظام."
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={filteredGroups.length === 0}
            onClick={() => {
              const allRows = filteredGroups.flatMap((g) =>
                g.rows.map((r) => ({
                  group: g.label,
                  code: r.code,
                  name: r.parentId == null ? r.name : `↳ ${r.name}`,
                  role: formatSystemRoleAr(r.systemRole) || "—",
                })),
              );
              printReportDoc({
                title: "دليل وشجرة الحسابات المعتمدة",
                columns: [
                  { key: "group", label: "التصنيف" },
                  { key: "code", label: "رمز الحساب", align: "center" },
                  { key: "name", label: "اسم الحساب" },
                  { key: "role", label: "الربط المحاسبي" },
                ],
                rows: allRows,
                summary: [{ label: "إجمالي الحسابات", value: `${allRows.length} حساب`, large: true, bold: true, currency: false }],
              });
            }}
          >
            <Printer aria-hidden className="size-4" /> طباعة A4
          </Button>
        }
      />
      <div className="max-w-md">
        <UnifiedSearchInput
          value={search}
          onChange={setSearch}
          placeholder="ابحث برمز الحساب أو الاسم أو الدور النظامي…"
          barcode={false}
          debounceMs={0}
        />
      </div>
      {tree.isLoading && <p className="text-sm text-muted-foreground">{ACTION_LABELS.loading}</p>}
      {tree.isError && (
        <ErrorState
          message={tree.error?.message || "تعذّر تحميل شجرة الحسابات."}
          onRetry={() => void tree.refetch()}
        />
      )}
      {!tree.isLoading && !tree.isError && filteredGroups.length === 0 && (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {search.trim() ? "لا توجد حسابات مطابقة للبحث." : "لا حسابات بعد."}
          </CardContent>
        </Card>
      )}
      {filteredGroups.map((g) => (
        <Card key={g.type}>
          <CardHeader className="py-3">
            <CardTitle className={`text-base ${TYPE_TONE[g.type] ?? ""}`}>{g.label}</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {/* مُضمَّن: البطاقة تحمل عنوان المجموعة، وشريطُ حالةٍ لكل نوعِ حسابٍ ضجيجٌ لا معلومة. */}
            <DataTable<AccountRow>
              embedded
              searchable={false}
              bounded={false}
              pageSize={Infinity}
              data={g.rows}
              columns={accountColumns}
              /* `!bg-…`: تلوينُ `odd:`/`even:` في `DataTable` أعلى تخصّصاً من صنف خلفيةٍ
                 عاديّ ⇒ بلا `!` تفقد الرؤوسُ الخمسةُ تمييزَها البصريّ ولا يبقى إلّا الخطّ العريض. */
              getRowClassName={(a) => (a.parentId == null ? "!bg-muted/30 font-semibold" : undefined)}
              emptyText="لا حسابات."
            />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
