/**
 * JournalEntriesList — سجل القيود اليومية اليدوية والتسويات المحاسبية.
 *
 * يوفر استعراضاً وتدقيقاً رقابياً لكافة القيود المحاسبية اليدوية مع تفاصيل أسطرها،
 * أطرافها المحاسبية، ومبالغ التوازن المالي.
 */
import { useEffect, useMemo, useState } from "react";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { Link } from "wouter";
import {
  BookOpen,
  Calendar,
  Building2,
  Eye,
  Plus,
  Printer,
  Scale,
  User,
  ArrowRight,
} from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { PageHeader } from "@/components/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { notify } from "@/lib/notify";
import { AppSelect } from "@/components/ui/AppSelect";
import { DataTable } from "@/components/data-table/DataTable";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { fmtAr } from "@/lib/money";
import { fmtBaghdadDate } from "@/lib/date";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { doubleEntryRoleLabel } from "@/lib/doubleEntryRoleLabels";
import { trpc, type RouterOutputs } from "@/lib/trpc";

const ACCOUNT_TYPE_AR: Record<string, string> = {
  ASSET: "أصول",
  LIABILITY: "التزامات",
  EQUITY: "حقوق ملكية",
  REVENUE: "إيرادات",
  EXPENSE: "مصروفات",
};

type JournalRow = RouterOutputs["accounts"]["listManualJournals"]["rows"][number];

export default function JournalEntriesList() {
  const [branchId, setBranchId] = useState<string>("");
  const [fromDate, setFromDate] = useState<string>("");
  const [toDate, setToDate] = useState<string>("");
  const [selectedJournal, setSelectedJournal] = useState<JournalRow | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [showReverseBox, setShowReverseBox] = useState(false);
  const [page, setPage] = useState(0);
  const pageSize = 50;
  const utils = trpc.useUtils();
  const reverseMut = trpc.accounts.reverseManualJournal.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم عكس القيد بقيد مرآة #${res.reversalJournalId}`);
      setReverseReason("");
      setShowReverseBox(false);
      setSelectedJournal(null);
      void utils.accounts.listManualJournals.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const [searchTerm, setSearchTerm] = useState("");

  const meQ = trpc.auth.me.useQuery();
  const canCreateJournal = useOperationPermission("accounts.createManualJournal").allowed;
  const canReverseJournal = useOperationPermission("accounts.reverseManualJournal").allowed;
  const canCrossAllBranches = meQ.data?.role === "admin" || meQ.data?.isOwner === true;
  const userBranchStr = meQ.data?.branchId != null ? String(meQ.data.branchId) : "";
  useEffect(() => {
    if (!canCrossAllBranches && userBranchStr && branchId !== userBranchStr) {
      setBranchId(userBranchStr);
    }
  }, [canCrossAllBranches, userBranchStr, branchId]);

  const branchesQ = trpc.branches.list.useQuery();
  const branches = branchesQ.data ?? [];

  const journalsQ = trpc.accounts.listManualJournals.useQuery(
    {
      branchId: branchId ? Number(branchId) : undefined,
      from: fromDate || undefined,
      to: toDate || undefined,
      limit: pageSize,
      offset: page * pageSize,
      search: searchTerm || undefined,
    },
    {
      placeholderData: (prev) => prev,
    },
  );

  const rows = journalsQ.data?.rows ?? [];
  const total = journalsQ.data?.total ?? 0;

  const columns = useMemo<ColumnDef<JournalRow, unknown>[]>(
    () => [
      {
        id: "id",
        header: "رقم القيد",
        accessorFn: (r) => r.id,
        cell: ({ row }) => (
          <div className="font-mono font-bold text-primary">
            #{row.original.id}
          </div>
        ),
      },
      {
        id: "entryDate",
        header: "تاريخ القيد",
        accessorFn: (r) => r.entryDate,
        cell: ({ row }) => (
          <div className="font-mono text-sm">
            {row.original.entryDate}
          </div>
        ),
      },
      {
        id: "branchName",
        header: "الفرع",
        accessorFn: (r) => r.branchName ?? "المركز العام",
        cell: ({ row }) => (
          <div className="text-sm font-medium">
            {row.original.branchName ?? "المركز العام"}
          </div>
        ),
      },
      {
        id: "notes",
        header: "البيان المحاسبي (سبب التسوية)",
        accessorFn: (r) => r.notes ?? "",
        cell: ({ row }) => (
          <div className="text-sm max-w-md truncate" title={row.original.notes ?? ""}>
            {row.original.notes || "—"}
          </div>
        ),
      },
      {
        id: "amount",
        header: "المبلغ المتوازن",
        accessorFn: (r) => r.amount,
        cell: ({ row }) => (
          <div className="font-mono font-bold text-money-positive">
            {fmtAr(row.original.amount)} د.ع
          </div>
        ),
      },
      {
        id: "createdByName",
        header: "المسجل",
        accessorFn: (r) => r.createdByName ?? "",
        cell: ({ row }) => (
          <div className="text-xs text-muted-foreground flex items-center gap-1">
            <User className="size-3" />
            {row.original.createdByName ?? "—"}
          </div>
        ),
      },
      {
        id: "actions",
        header: "التفاصيل",
        cell: ({ row }) => (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSelectedJournal(row.original)}
            className="flex items-center gap-1 text-primary hover:text-primary/80"
          >
            <Eye className="size-3.5" />
            عرض السطور
          </Button>
        ),
      },
    ],
    [],
  );

  return (
    <div className="space-y-2.5 max-w-7xl mx-auto p-4 md:p-6" dir="rtl">
      <PageHeader
        title="سجل القيود اليومية اليدوية"
        description="استعراض وتدقيق قيود اليومية اليدوية والتسويات المعتمدة."
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              disabled={rows.length === 0}
              onClick={() => {
                printReportDoc({
                  title: "سجل القيود اليومية اليدوية",
                  orientation: "landscape",
                  headerExtra: [
                    ...(fromDate || toDate ? [{ label: "الفترة", value: `${fromDate || "البداية"} — ${toDate || "اليوم"}` }] : []),
                    ...(branchId ? [{ label: "الفرع", value: branches.find((b) => String(b.id) === branchId)?.name ?? branchId }] : []),
                  ],
                  columns: [
                    { key: "id", label: "رقم القيد", align: "center" },
                    { key: "date", label: "التاريخ", align: "center" },
                    { key: "branch", label: "الفرع" },
                    { key: "notes", label: "البيان" },
                    { key: "amount", label: "المبلغ المتوازن", align: "left" },
                    { key: "createdBy", label: "أعدّه" },
                  ],
                  rows: rows.map((j) => ({
                    id: String(j.id),
                    date: fmtBaghdadDate(j.entryDate),
                    branch: j.branchName ?? "المركز العام",
                    notes: j.notes || "—",
                    amount: `${fmtAr(j.amount)} د.ع`,
                    createdBy: j.createdByName ?? "—",
                  })),
                  summary: [{ label: "عدد القيود المعروضة", value: `${rows.length} قيد`, large: true, bold: true, currency: false }],
                });
              }}
            >
              <Printer aria-hidden className="size-4" />
              طباعة السجل
            </Button>
            {canCreateJournal && (
              <Link href="/journal/new">
                <Button size="sm" className="flex items-center gap-1.5">
                  <Plus aria-hidden className="size-4" />
                  قيد يدوي جديد
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {/* فلاتر البحث والفرز */}
      <Card>
        <CardContent className="p-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
            <div className="space-y-1.5">
              <label htmlFor="journal-entries-branch" className="text-xs font-semibold text-muted-foreground flex items-center gap-1">
                <Building2 aria-hidden className="size-3.5" />
                تصفية حسب الفرع
              </label>
              <AppSelect
                id="journal-entries-branch"
                aria-label="تصفية حسب الفرع"
                value={branchId}
                disabled={!canCrossAllBranches && Boolean(userBranchStr)}
                onValueChange={(val) => {
                  setBranchId(val);
                  setPage(0);
                }}
                className="w-full text-right"
              >
                {canCrossAllBranches && <option value="">جميع الفروع</option>}
                {branches
                  .filter((b) => canCrossAllBranches || !userBranchStr || String(b.id) === userBranchStr)
                  .map((b) => (
                    <option key={b.id} value={String(b.id)}>
                      {b.name}
                    </option>
                  ))}
              </AppSelect>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="journal-from-date" className="text-xs font-semibold text-muted-foreground flex items-center gap-1">
                <Calendar className="size-3.5" />
                من تاريخ
              </label>
              <Input
                id="journal-from-date"
                type="date"
                value={fromDate}
                onChange={(e) => {
                  setFromDate(e.target.value);
                  setPage(0);
                }}
                className="w-full text-right"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="journal-to-date" className="text-xs font-semibold text-muted-foreground flex items-center gap-1">
                <Calendar className="size-3.5" />
                إلى تاريخ
              </label>
              <Input
                id="journal-to-date"
                type="date"
                value={toDate}
                onChange={(e) => {
                  setToDate(e.target.value);
                  setPage(0);
                }}
                className="w-full text-right"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* جدول القيود */}
      <DataTable
        columns={columns}
        data={rows}
        loading={journalsQ.isLoading}
        errorState={{
          isError: journalsQ.isError,
          message: journalsQ.error?.message,
          onRetry: () => journalsQ.refetch(),
        }}
        serverPagination={{
          page,
          pageSize,
          total,
          onPageChange: (p) => setPage(p),
          isFetching: journalsQ.isFetching,
        }}
        serverSearch={{
          value: searchTerm,
          onChange: (v) => {
            setSearchTerm(v);
            setPage(0);
          },
        }}
        searchPlaceholder="البحث في بيان القيد أو رقم القيد..."
        emptyText="لا توجد قيود يومية مسجلة بهذه المعايير."
      />

      {/* نافذة معاينة سطور القيد */}
      {selectedJournal && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setSelectedJournal(null);
              setShowReverseBox(false);
              setReverseReason("");
            }
          }}
        >
          <DialogContent className="sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <BookOpen className="size-5 text-primary" />
                تفاصيل قيد اليومية #{selectedJournal.id}
              </DialogTitle>
              <DialogDescription>
                تاريخ: {selectedJournal.entryDate} | الفرع: {selectedJournal.branchName ?? "المركز العام"} | بواسطة: {selectedJournal.createdByName ?? "—"}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 pt-2">
              <div className="p-3 bg-muted/40 rounded-lg text-sm">
                <span className="font-semibold">البيان العام: </span>
                {selectedJournal.notes || "لا يوجد بيان"}
              </div>

              {/* أسطر القيد */}
              <div className="space-y-2">
                <h4 className="text-sm font-semibold flex items-center gap-1.5 text-muted-foreground">
                  <Scale className="size-4" />
                  أسطر القيد المتوازن
                </h4>
                <div className="border rounded-lg divide-y bg-background">
                  {selectedJournal.lines.map((line, idx) => (
                    <div
                      key={line.id ?? idx}
                      className="p-3 grid grid-cols-1 sm:grid-cols-12 gap-2 text-sm items-center"
                    >
                      <div className="sm:col-span-5">
                        <div className="font-medium text-foreground">
                          {line.accountCode} - {line.accountName}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          تصنيف الحساب: {line.accountType ? (ACCOUNT_TYPE_AR[line.accountType] ?? line.accountType) : "—"}
                          {line.role ? ` (${doubleEntryRoleLabel(line.role)})` : ""}
                          {line.customerName && ` | الزبون: ${line.customerName}`}
                          {line.supplierName && ` | المجهز: ${line.supplierName}`}
                        </div>
                      </div>

                      <div className="sm:col-span-3 text-start font-mono">
                        {line.debit && Number(line.debit) > 0 ? (
                          <span className="text-money-positive font-bold">
                            مدين: {fmtAr(line.debit)} د.ع
                          </span>
                        ) : null}
                      </div>

                      <div className="sm:col-span-3 text-start font-mono">
                        {line.credit && Number(line.credit) > 0 ? (
                          <span className="text-[var(--sem-info)] font-bold">
                            دائن: {fmtAr(line.credit)} د.ع
                          </span>
                        ) : null}
                      </div>

                      <div className="sm:col-span-1 text-center text-xs text-muted-foreground">
                        {idx + 1}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3 bg-primary/10 border border-primary/20 rounded-lg flex flex-wrap items-center justify-between gap-2 font-mono font-bold text-sm">
                <span>إجمالي القيد المتوازن:</span>
                <div className="flex items-center gap-3">
                  <span className="text-primary">{fmtAr(selectedJournal.amount)} د.ع</span>
                  {canReverseJournal && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1.5 font-sans text-destructive"
                      onClick={() => setShowReverseBox((v) => !v)}
                    >
                      عكس القيد
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="gap-1.5 font-sans"
                    onClick={() => {
                      printReportDoc({
                        title: "سند قيد يومية محاسبي",
                        docNum: `JV-${selectedJournal.id}`,
                        docDate: fmtBaghdadDate(selectedJournal.entryDate),
                        meta: [
                          {
                            title: "بيانات القيد",
                            variant: "green",
                            fields: [
                              { label: "الفرع", value: selectedJournal.branchName ?? "المركز العام" },
                              { label: "التاريخ", value: fmtBaghdadDate(selectedJournal.entryDate) },
                              { label: "أعدّه", value: selectedJournal.createdByName ?? "—" },
                            ],
                          },
                          {
                            title: "البيان العام",
                            variant: "gray",
                            fields: [{ label: "الشرح", value: selectedJournal.notes || "لا يوجد بيان" }],
                          },
                        ],
                        columns: [
                          { key: "code", label: "رمز الحساب", align: "center" },
                          { key: "account", label: "الحساب والطرف" },
                          { key: "debit", label: "مدين (د.ع)", align: "left" },
                          { key: "credit", label: "دائن (د.ع)", align: "left" },
                        ],
                        rows: selectedJournal.lines.map((line) => ({
                          code: line.accountCode ?? "—",
                          account: [
                            line.accountName,
                            line.role ? doubleEntryRoleLabel(line.role) : null,
                            line.customerName ? `الزبون: ${line.customerName}` : null,
                            line.supplierName ? `المجهز: ${line.supplierName}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · "),
                          debit: line.debit && Number(line.debit) > 0 ? fmtAr(line.debit) : "—",
                          credit: line.credit && Number(line.credit) > 0 ? fmtAr(line.credit) : "—",
                        })),
                        summary: [
                          { label: "إجمالي القيد المتوازن", value: `${fmtAr(selectedJournal.amount)} د.ع`, large: true, bold: true },
                        ],
                        tafqit: formatArabicMoneyWords(selectedJournal.amount),
                        signatures: [
                          { label: "إعداد المحاسب", name: selectedJournal.createdByName ?? undefined },
                          { label: "تدقيق واعتماد الإدارة" },
                        ],
                      });
                    }}
                  >
                    <Printer aria-hidden className="size-4" />
                    طباعة سند القيد A4
                  </Button>
                </div>
              </div>
              {canReverseJournal && showReverseBox && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                  <Input
                    value={reverseReason}
                    onChange={(e) => setReverseReason(e.target.value)}
                    placeholder="سبب عكس القيد اليدوي (5 أحرف على الأقل)…"
                    className="min-w-52 flex-1"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={reverseMut.isPending || reverseReason.trim().length < 5}
                    onClick={() =>
                      reverseMut.mutate({
                        journalId: selectedJournal.id,
                        entryDate: new Intl.DateTimeFormat("en-CA", {
                          timeZone: "Asia/Baghdad",
                        }).format(new Date()),
                        reason: reverseReason.trim(),
                      })
                    }
                  >
                    {reverseMut.isPending ? "جارٍ العكس…" : "تأكيد عكس القيد"}
                  </Button>
                </div>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
