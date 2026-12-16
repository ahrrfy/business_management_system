import { useMemo, useState, type FormEvent } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Printer } from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { useSaveShortcuts } from "@/hooks/useSaveShortcuts";
import { fmtDate } from "@/lib/date";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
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
      ...(isOwner
        ? [
            {
              id: "ownerReverse",
              header: "إجراء المالك",
              cell: ({ row }: { row: { original: DisbursementRow } }) =>
                row.original.receiptStatus === "REVERSED" ? (
                  <Badge variant="outline" className="text-[11px] border-destructive/40 text-destructive">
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
    const rows = (disbursementsQuery.data ?? [])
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

  return (
    <div className="space-y-4">
      {canManage && (
        <Card>
          <CardContent className="p-4">
            <form onSubmit={onSubmit} className="space-y-3">
              <div className="text-sm font-bold">
                {editId
                  ? "تعديل جهة مستحقة في الدليل"
                  : "إضافة سريعة لمصرف شرعي أو عائلة متعففة"}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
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

      <Card>
        <CardContent className="p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold">سجل دفعات وسندات الصرف الفعلية</h2>
            <Button
              variant="outline"
              size="sm"
              disabled={(disbursementsQuery.data?.length ?? 0) === 0}
              onClick={printDisbursementLedger}
            >
              <Printer className="size-3.5 me-1.5" />
              {ACTION_LABELS.print} الكشف
            </Button>
          </div>
          <DataTable
            columns={disbColumns}
            data={disbursementsQuery.data ?? []}
            emptyText="لا توجد سندات صرف منفذة بعد."
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-2">
          <h2 className="text-sm font-bold">دليل المصارف والجهات المستحقة</h2>
          <DataTable
            columns={benefColumns}
            data={beneficiariesQuery.data ?? []}
            emptyText="الدليل فارغ حالياً؛ يمكنك إضافة جهات الصرف المعتمدة لتسريع الصرف الشهري بنقرة واحدة."
          />
        </CardContent>
      </Card>
    </div>
  );
}
