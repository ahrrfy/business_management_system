import { useMemo, useState, type FormEvent } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Printer } from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { useSaveShortcuts } from "@/hooks/useSaveShortcuts";
import { fmtBaghdadDate, fmtDate } from "@/lib/date";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { printDoc } from "@/lib/printing/print";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReverseCharityDisbursementButton } from "./ZakatOwnerReversalButtons";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  CHARITY_BENEFICIARY_CATEGORIES,
  charityBeneficiaryCompact,
  charityPaymentMethodCompact,
  type CharityBeneficiaryCategory,
} from "@shared/zakatSadaqahTerms";

type BeneficiaryRow = RouterOutputs["zakatSadaqah"]["listBeneficiaries"][number];
type DisbursementRow = RouterOutputs["zakatSadaqah"]["listDisbursements"][number];

interface BeneficiariesAndLedgerViewProps {
  canManageBeneficiaries: boolean;
}

export function BeneficiariesAndLedgerView({
  canManageBeneficiaries: canManage,
}: BeneficiariesAndLedgerViewProps) {
  const utils = trpc.useUtils();
  const meQuery = trpc.auth.me.useQuery();
  const isOwner = Boolean(meQuery.data?.isOwner);
  const beneficiariesQuery = trpc.zakatSadaqah.listBeneficiaries.useQuery();
  const disbursementsQuery = trpc.zakatSadaqah.listDisbursements.useQuery({
    limit: 200,
  });

  const [editId, setEditId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] =
    useState<CharityBeneficiaryCategory>("POOR_FAMILIES");
  const [contactPhone, setContactPhone] = useState("");
  const [locationNote, setLocationNote] = useState("");
  const [kindFilter, setKindFilter] = useState<"" | "ZAKAT_ASSESSMENT" | "SADAQAH_RUN">("");
  const [ledgerQuery, setLedgerQuery] = useState("");

  const upsertMutation = trpc.zakatSadaqah.upsertBeneficiary.useMutation({
    onSuccess: async () => {
      notify.ok(ACTION_LABELS.saved, "تم حفظ بيانات الجهة المستحقة في الدليل.");
      setEditId(null);
      setName("");
      setContactPhone("");
      setLocationNote("");
      await utils.zakatSadaqah.listBeneficiaries.invalidate();
    },
    onError: (err) => notify.err(err),
  });

  function submitBeneficiary() {
    if (!canManage || upsertMutation.isPending || name.trim().length < 2) return;
    upsertMutation.mutate({
      id: editId,
      name: name.trim(),
      category,
      contactPhone: contactPhone.trim() || null,
      locationNote: locationNote.trim() || null,
      isActive: true,
    });
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    submitBeneficiary();
  }

  useSaveShortcuts({
    enabled: canManage && !upsertMutation.isPending && name.trim().length >= 2,
    onSave: submitBeneficiary,
  });

  const benefColumns = useMemo<ColumnDef<BeneficiaryRow>[]>(
    () => [
      {
        accessorKey: "name",
        header: "الجهة / العائلة المستحقة",
        cell: ({ row }) => <span className="font-bold">{row.original.name}</span>,
      },
      {
        accessorKey: "category",
        header: "المصرف الشرعي",
        cell: ({ row }) => (
          <Badge variant="secondary">
            {charityBeneficiaryCompact(row.original.category)}
          </Badge>
        ),
      },
      {
        accessorKey: "contactPhone",
        header: "الهاتف",
        cell: ({ row }) => (
          <span dir="ltr" className="tabular-nums text-xs">
            {row.original.contactPhone || "—"}
          </span>
        ),
      },
      {
        accessorKey: "locationNote",
        header: "العنوان / ملاحظة",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            {row.original.locationNote || "—"}
          </span>
        ),
      },
      ...(canManage
        ? ([
            {
              id: "actions",
              header: "الإجراء",
              cell: ({ row }) => (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEditId(row.original.id);
                    setName(row.original.name);
                    setCategory(row.original.category);
                    setContactPhone(row.original.contactPhone ?? "");
                    setLocationNote(row.original.locationNote ?? "");
                  }}
                >
                  {ACTION_LABELS.edit}
                </Button>
              ),
            },
          ] satisfies ColumnDef<BeneficiaryRow>[])
        : []),
    ],
    [canManage],
  );

  const disbColumns = useMemo<ColumnDef<DisbursementRow>[]>(
    () => [
      {
        accessorKey: "voucherNumber",
        header: "رقم سند الصرف",
        cell: ({ row }) => (
          <span className="font-bold tabular-nums">
            {row.original.voucherNumber ?? `#${row.original.receiptId}`}
          </span>
        ),
      },
      {
        accessorKey: "kind",
        header: "النوع",
        cell: ({ row }) => (
          <Badge
            variant={
              row.original.kind === "ZAKAT_ASSESSMENT" ? "default" : "secondary"
            }
          >
            {row.original.kind === "ZAKAT_ASSESSMENT"
              ? "زكاة راس المال"
              : "صدقة جارية"}
          </Badge>
        ),
      },
      {
        accessorKey: "beneficiaryName",
        header: "المستفيد المستلم",
        cell: ({ row }) => (
          <span className="font-medium">{row.original.beneficiaryName}</span>
        ),
      },
      {
        accessorKey: "amount",
        header: "المبلغ المنصرف",
        cell: ({ row }) => (
          <span className="font-bold tabular-nums text-money-positive">
            {fmtAr(row.original.amount)}
          </span>
        ),
      },
      {
        accessorKey: "paymentMethod",
        header: "وسيلة الصرف",
        meta: { wrap: true },
        cell: ({ row }) => (
          <span className="text-xs">
            {charityPaymentMethodCompact(row.original.paymentMethod)}
            {row.original.referenceNumber
              ? ` (${row.original.referenceNumber})`
              : ""}
          </span>
        ),
      },
      {
        accessorKey: "executedAt",
        header: "التاريخ",
        cell: ({ row }) => (
          <span className="text-xs tabular-nums">
            {fmtDate(new Date(row.original.executedAt))}
          </span>
        ),
      },
      {
        accessorKey: "executedByName",
        header: "المنفذ",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            {row.original.executedByName ?? "—"}
          </span>
        ),
      },
      {
        id: "printReceipt",
        header: "السند",
        cell: ({ row }: { row: { original: DisbursementRow } }) => {
          const d = row.original;
          const vNo = d.voucherNumber ?? `#${d.receiptId}`;
          const kindLabel = d.kind === "ZAKAT_ASSESSMENT" ? "زكاة رأس المال" : "صدقة جارية";
          const isRev = d.receiptStatus === "REVERSED";
          return (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5"
                onClick={() => {
                  printReportDoc({
                    title: isRev ? "سند صرف خيري (معكوس — لا يُعدّ سند صرف نافذاً)" : "سند تسليم زكاة / صدقة",
                    docNum: vNo,
                    docDate: fmtBaghdadDate(d.executedAt),
                    ...(isRev ? { note: "معكوس — لا يُعدّ سند صرف نافذاً" } : {}),
                    meta: [
                      {
                        title: "بيانات المستفيد والصرف",
                        variant: isRev ? "gray" : "green",
                        fields: [
                          { label: "المستفيد", value: d.beneficiaryName },
                          { label: "النوع", value: kindLabel },
                          { label: "وسيلة الصرف", value: charityPaymentMethodCompact(d.paymentMethod) },
                          ...(isRev ? [{ label: "حالة السند", value: "معكوس — لا يُعدّ سند صرف نافذاً" }] : []),
                        ],
                      },
                    ],
                    columns: [{ key: "desc", label: "البيان" }, { key: "amount", label: "المبلغ (د.ع)", align: "left" }],
                    rows: [{ desc: `${kindLabel} — ${d.beneficiaryName}`, amount: fmtAr(d.amount) }],
                    summary: [{ label: isRev ? "إجمالي المبلغ (معكوس)" : "إجمالي المبلغ المصروف", value: `${fmtAr(d.amount)} د.ع`, large: true, bold: true }],
                    tafqit: formatArabicMoneyWords(d.amount),
                    ...(isRev
                      ? {}
                      : {
                          signatures: [
                            { label: "توقيع المسلّم", name: d.executedByName ?? undefined },
                            { label: "توقيع وبصمة المستفيد" },
                          ],
                        }),
                  });
                }}
              >
                <Printer aria-hidden className="size-3" /> A4
              </button>
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5"
                onClick={() => {
                  void printDoc({
                    kind: "receipt",
                    title: isRev ? "معكوس — لا يُعدّ سند صرف نافذاً" : "سند تسليم زكاة / صدقة",
                    subtitle: vNo,
                    meta: [
                      `المستفيد: ${d.beneficiaryName}`,
                      `النوع: ${kindLabel}`,
                      `التاريخ: ${fmtBaghdadDate(d.executedAt)}`,
                      `الوسيلة: ${charityPaymentMethodCompact(d.paymentMethod)}`,
                      ...(isRev ? ["الحالة: معكوس — لا يُعدّ سند صرف نافذاً"] : []),
                    ],
                    columns: ["البيان", "المبلغ"],
                    rows: [[kindLabel, `${fmtAr(d.amount)} د.ع`]],
                    totals: [
                      { label: isRev ? "المبلغ (معكوس)" : "الصافي المصروف", value: `${fmtAr(d.amount)} د.ع`, emphasize: true },
                      { label: "تفقيط", value: formatArabicMoneyWords(d.amount) },
                    ],
                    footer: isRev ? "معكوس — لا يُعدّ سند صرف نافذاً" : "توقيع المستفيد: ____________________",
                  }).then((res) => {
                    if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                  });
                }}
              >
                80مم
              </button>
            </div>
          );
        },
      },
      ...(isOwner
        ? [
            {
              id: "ownerReverse",
              header: "إجراء المالك",
              cell: ({ row }: { row: { original: DisbursementRow } }) =>
                row.original.receiptStatus === "REVERSED" ? (
                  <Badge variant="outline" className="text-2xs border-destructive/40 text-destructive">
                    معكوس
                  </Badge>
                ) : (
                  <ReverseCharityDisbursementButton
                    disbursementId={Number(row.original.id)}
                    voucherLabel={
                      row.original.voucherNumber ?? `#${row.original.receiptId}`
                    }
                    onSuccess={() => {
                      void utils.zakatSadaqah.invalidate();
                    }}
                  />
                ),
            } satisfies ColumnDef<DisbursementRow>,
          ]
        : []),
    ],
    [isOwner, utils],
  );

  function printDisbursementLedger() {
    const rows = filteredDisbursements
      .filter((d) => d.receiptStatus !== "REVERSED")
      .map((d) => ({
      voucher: d.voucherNumber ?? `#${d.receiptId}`,
      kind: d.kind === "ZAKAT_ASSESSMENT" ? "زكاة رأس المال" : "صدقة جارية",
      beneficiary: d.beneficiaryName,
      method: charityPaymentMethodCompact(d.paymentMethod),
      date: fmtDate(new Date(d.executedAt)),
      amount: fmtAr(d.amount),
    }));
    printReportDoc({
      title: "سجل سندات صرف الزكاة والصدقات الموثقة",
      columns: [
        { key: "voucher", label: "رقم السند" },
        { key: "kind", label: "النوع" },
        { key: "beneficiary", label: "المستفيد" },
        { key: "method", label: "الوسيلة" },
        { key: "date", label: "التاريخ" },
        { key: "amount", label: "المبلغ", align: "left" },
      ],
      rows,
    });
  }

  const filteredDisbursements = useMemo(() => {
    const all = disbursementsQuery.data ?? [];
    const q = ledgerQuery.trim().toLowerCase();
    return all.filter((d) => {
      if (kindFilter && d.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        (d.voucherNumber ?? "").toLowerCase().includes(q) ||
        d.beneficiaryName.toLowerCase().includes(q) ||
        (d.referenceNumber ?? "").toLowerCase().includes(q)
      );
    });
  }, [disbursementsQuery.data, kindFilter, ledgerQuery]);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 rounded-xl border border-border/75 bg-muted/35 px-2.5 py-1.5">
        <AppSelect
          value={kindFilter}
          onValueChange={(v) => setKindFilter(v as typeof kindFilter)}
          aria-label="نوع الصرف"
          className="h-8 w-44 text-xs shrink-0"
        >
          <option value="">كل سندات الصرف</option>
          <option value="SADAQAH_RUN">صدقة جارية</option>
          <option value="ZAKAT_ASSESSMENT">زكاة رأس المال</option>
        </AppSelect>

        <div className="min-w-48 flex-1">
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={ledgerQuery}
            onChange={setLedgerQuery}
            placeholder="بحث برقم سند الصرف أو المستفيد أو المرجع..."
            className="h-8 text-xs"
          />
        </div>

        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs shrink-0"
          disabled={filteredDisbursements.length === 0}
          onClick={printDisbursementLedger}
        >
          <Printer className="size-3.5 me-1.5" aria-hidden />
          {ACTION_LABELS.print} الكشف
        </Button>
      </div>

      <Card className="overflow-hidden py-0 gap-0">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
          <h2 className="text-xs font-bold">سجل دفعات وسندات الصرف الفعلية</h2>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {filteredDisbursements.length} سند
          </span>
        </div>
        <CardContent className="p-0">
          <DataTable
            embedded
            bounded={false}
            searchable={false}
            columns={disbColumns}
            data={filteredDisbursements}
            externalFiltersActive={Boolean(kindFilter || ledgerQuery.trim())}
            emptyText="لا توجد سندات صرف منفذة بعد."
          />
        </CardContent>
      </Card>

      {canManage && (
        <Card className="py-3 gap-0">
          <CardContent className="px-3.5 py-0">
            <form onSubmit={onSubmit} className="space-y-2.5">
              <div className="text-xs font-bold">
                {editId
                  ? "تعديل جهة مستحقة في الدليل"
                  : "إضافة مصرف شرعي أو عائلة متعففة للدليل"}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <div className="space-y-1">
                  <Label htmlFor="benef-name">الاسم</Label>
                  <Input
                    id="benef-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="اسم العائلة أو المؤسسة الخيرية"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="benef-cat">المصرف الشرعي</Label>
                  <AppSelect
                    id="benef-cat"
                    value={category}
                    onValueChange={(v) =>
                      setCategory(v as CharityBeneficiaryCategory)
                    }
                  >
                    {CHARITY_BENEFICIARY_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {charityBeneficiaryCompact(c)}
                      </option>
                    ))}
                  </AppSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="benef-phone">الهاتف (اختياري)</Label>
                  <IntlPhoneInput
                    id="benef-phone"
                    value={contactPhone}
                    onChange={setContactPhone}
                    className="h-[34px] bg-background [&_select]:h-full [&_select]:bg-muted/40 [&_select]:text-foreground [&_input]:h-full [&_input]:border-0"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="benef-loc">العنوان / بيان</Label>
                  <Input
                    id="benef-loc"
                    value={locationNote}
                    onChange={(e) => setLocationNote(e.target.value)}
                    placeholder="المنطقة أو نوع الكفالة"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                {editId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setEditId(null);
                      setName("");
                      setContactPhone("");
                      setLocationNote("");
                    }}
                  >
                    {ACTION_LABELS.cancel}
                  </Button>
                )}
                <SubmitButton
                  size="sm"
                  pending={upsertMutation.isPending}
                  pendingText={ACTION_LABELS.saving}
                >
                  {editId ? ACTION_LABELS.saveChanges : "حفظ في الدليل"}
                </SubmitButton>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <Card className="overflow-hidden py-0 gap-0">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
          <h2 className="text-xs font-bold">دليل المصارف والجهات المستحقة</h2>
        </div>
        <CardContent className="p-3">
          <DataTable
            columns={benefColumns}
            data={beneficiariesQuery.data ?? []}
            emptyText="الدليل فارغ حالياً؛ يمكنك إضافة جهات الصرف المعتمدة لتسريع الصرف الشهري."
          />
        </CardContent>
      </Card>
    </div>
  );
}
