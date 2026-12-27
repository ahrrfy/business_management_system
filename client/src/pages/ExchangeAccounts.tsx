import { useCallback, useMemo, useState } from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { Building2, Plus, Pencil, Power, DollarSign, FileSpreadsheet, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { DataTable } from "@/components/data-table/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { StatCard } from "@/components/StatCard";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { canSeeGate } from "@/lib/navVisibility";
import { trpc } from "@/lib/trpc";
import type { OperationPolicy } from "@shared/operationPermissions";
import type { PermissionMap, RoleKey } from "@shared/permissions";
import { notify } from "@/lib/notify";
import { D, fmtAr } from "@/lib/money";
import { BalanceTag, netExposureIqd, NetExposureTag, type ExchangeRow } from "@/components/exchange/shared";
import { RowActions } from "@/components/list";
import { exportRows } from "@/lib/export";
import { printExchangeHousesListDoc } from "@/lib/printing/printExchangeStatement";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { fmtDateTime } from "@/lib/date";

export default function ExchangeAccounts() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const createPerm = useOperationPermission("exchange.create");
  const effectiveRole = (me.data?.isOwner ? "admin" : me.data?.role) as RoleKey | undefined;
  const effectiveOverride = (
    me.data?.isOwner ? null : (me.data?.permissionsOverride ?? null)
  ) as PermissionMap | null;
  const effectiveOperationPolicy =
    !me.data?.isOwner &&
    (me.data as { operationPolicyEnabled?: boolean } | undefined)?.operationPolicyEnabled
      ? (me.data as { resolvedOperationPolicy?: OperationPolicy } | undefined)?.resolvedOperationPolicy ?? null
      : null;
  const canCreateExchange =
    Boolean(effectiveRole) &&
    createPerm.allowed &&
    canSeeGate(
      { operations: ["exchange.create"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
      effectiveRole,
      effectiveOverride,
      effectiveOperationPolicy,
    );
  const list = trpc.exchange.list.useQuery({ limit: 200, offset: 0 });
  const [editing, setEditing] = useState<ExchangeRow | null>(null);
  const [creating, setCreating] = useState(false);

  const setActive = trpc.exchange.setActive.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث حالة الصيرفة");
      void utils.exchange.list.invalidate();
    },
    onError: (e) => notify.err(e.message),
  });

  const rows = (list.data ?? []) as ExchangeRow[];
  const totals = useMemo(() => {
    let iqd = D(0);
    let usd = D(0);
    let net = D(0);
    for (const r of rows) {
      iqd = iqd.plus(D(r.balanceIqd));
      usd = usd.plus(D(r.balanceUsd));
      net = net.plus(D(netExposureIqd(r)));
    }
    return { count: rows.length, iqd: iqd.toFixed(2), usd: usd.toFixed(2), net: net.toFixed(2) };
  }, [rows]);

  const cols: ColumnDef<ExchangeRow>[] = useMemo(
    () => [
      { header: "الصيرفة", accessorKey: "name" },
      {
        header: "الهاتف",
        accessorKey: "phone",
        cell: ({ row }) => <span dir="ltr" className="text-xs text-muted-foreground">{row.original.phone || "—"}</span>,
      },
      {
        header: "رصيد الدينار",
        accessorKey: "balanceIqd",
        cell: ({ row }) => <BalanceTag value={row.original.balanceIqd} unit="د.ع" />,
      },
      {
        header: "رصيد الدولار",
        accessorKey: "balanceUsd",
        cell: ({ row }) => <BalanceTag value={row.original.balanceUsd} unit="$" />,
      },
      {
        header: "متوسط كلفة الدولار",
        accessorKey: "usdCostRate",
        cell: ({ row }) => (
          <span dir="ltr" className="tabular-nums text-xs">
            {D(row.original.usdCostRate).isZero() ? "—" : fmtAr(row.original.usdCostRate)}
          </span>
        ),
      },
      {
        header: "صافي التعرّض",
        id: "netExposure",
        cell: ({ row }) => <NetExposureTag house={row.original} />,
      },
      {
        header: "الحالة",
        accessorKey: "isActive",
        cell: ({ row }) => (
          <span className={`text-2xs rounded-full px-2 py-0.5 ${row.original.isActive ? "badge-status-active" : "badge-stock-out"}`}>
            {row.original.isActive ? "فعّالة" : "معطَّلة"}
          </span>
        ),
      },
      {
        header: "إجراء",
        id: "actions",
        cell: ({ row }) => (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "edit",
                kind: "edit",
                label: "تعديل",
                icon: Pencil,
                onSelect: () => setEditing(row.original),
                gate: { operations: ["exchange.update"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
              },
              {
                key: "toggle",
                kind: "approve",
                label: row.original.isActive ? "تعطيل" : "تفعيل",
                icon: Power,
                variant: row.original.isActive ? "destructive" : "default",
                disabled: setActive.isPending,
                disabledReason: "توجد عملية تحديث قيد التنفيذ",
                onSelect: () => setActive.mutate({ id: row.original.id, isActive: !row.original.isActive }),
                gate: { operations: ["exchange.setActive"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
              },
            ]}
          />
        ),
      },
    ],
    [setActive],
  );

  const printAccountsDoc = useCallback(() => {
    if (rows.length === 0) {
      notify.err("لا توجد صيرفات للطباعة");
      return;
    }
    if (!reservePrintWindow()) {
      notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      return;
    }
    const ok = printExchangeHousesListDoc({
      totals,
      printedByName: me.data?.name || "المحاسب",
      houses: rows.map((r) => ({
        name: r.name,
        phone: r.phone,
        balanceIqd: r.balanceIqd,
        balanceUsd: r.balanceUsd,
        usdCostRate: r.usdCostRate,
        netExposure: netExposureIqd(r),
        isActive: r.isActive,
      })),
      printRequestedAt: fmtDateTime(new Date()),
    });
    if (!ok) {
      releaseReservedPrintWindow();
      notify.err("تعذّر فتح نافذة الطباعة — تأكّد من السماح بالنوافذ المنبثقة.");
    }
  }, [rows, totals, me.data?.name]);

  const exportAccountsExcel = useCallback(() => {
    if (rows.length === 0) {
      notify.err("لا توجد صيرفات للتصدير");
      return;
    }
    exportRows(rows, {
      filename: "قائمة-الصيرفات-والارصدة",
      title: "أرصدة الصيرفات ومكاتب التحويل",
      columns: [
        { key: "name", header: "الصيرفة" },
        { key: "phone", header: "الهاتف", map: (r) => r.phone || "—" },
        { key: "legacyCode", header: "الرمز القديم", map: (r) => r.legacyCode || "—" },
        { key: "balanceIqd", header: "رصيد الدينار (د.ع)", money: true, map: (r) => Number(r.balanceIqd) },
        { key: "dirIqd", header: "اتجاه الدينار", map: (r) => (D(r.balanceIqd).isNegative() ? "علينا" : "لنا") },
        { key: "balanceUsd", header: "رصيد الدولار ($)", money: true, moneyPrecision: 2, map: (r) => Number(r.balanceUsd) },
        { key: "dirUsd", header: "اتجاه الدولار", map: (r) => (D(r.balanceUsd).isNegative() ? "علينا" : "لنا") },
        { key: "usdCostRate", header: "متوسط كلفة الدولار", map: (r) => (D(r.usdCostRate).isZero() ? "—" : Number(r.usdCostRate)) },
        { key: "netExposure", header: "صافي التعرّض (د.ع)", money: true, map: (r) => Number(netExposureIqd(r)) },
        { key: "dirNet", header: "اتجاه التعرّض", map: (r) => (D(netExposureIqd(r)).isNegative() ? "علينا" : "لنا") },
        { key: "isActive", header: "الحالة", map: (r) => (r.isActive ? "فعّالة" : "معطَّلة") },
        { key: "notes", header: "ملاحظات", map: (r) => r.notes || "—" },
      ],
      totalsRow: {
        name: "الإجمالي",
        balanceIqd: Number(totals.iqd),
        balanceUsd: Number(totals.usd),
        netExposure: Number(totals.net),
      },
    });
  }, [rows, totals]);

  return (
    <div className="space-y-2.5" dir="rtl">
      <PageHeader
        icon={<Building2 className="h-5 w-5 text-primary" />}
        title="الصيرفات (الصرّافون)"
        description="إدارة الصرّافين ومكاتب التحويل وأرصدتنا لديهم (دينار ودولار)."
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={printAccountsDoc}
              disabled={rows.length === 0}
              className="gap-1.5"
            >
              <Printer className="size-4" aria-hidden />
              طباعة / PDF
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={exportAccountsExcel}
              disabled={rows.length === 0}
              className="gap-1.5"
            >
              <FileSpreadsheet className="size-4" aria-hidden />
              تصدير Excel
            </Button>
            {canCreateExchange && (
              <Button size="sm" onClick={() => setCreating(true)} className="gap-1.5">
                <Plus className="h-4 w-4" />
                صيرفة جديدة
              </Button>
            )}
          </div>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <StatCard label="عدد الصيرفات" value={totals.count} icon={Building2} />
        <StatCard label="صافي أرصدتنا (دينار)" value={fmtAr(totals.iqd)} sub="موجب = لنا عندهم" tone={D(totals.iqd).isNegative() ? "negative" : "positive"} />
        <StatCard label="صافي أرصدتنا (دولار)" value={fmtAr(totals.usd)} sub="$" icon={DollarSign} tone={D(totals.usd).isNegative() ? "negative" : "positive"} />
        <StatCard
          label="صافي التعرّض الموحَّد (دينار)"
          value={fmtAr(totals.net)}
          sub="بسعر التكلفة المرجَّح — موجب = لنا، سالب = علينا"
          tone={D(totals.net).isNegative() ? "negative" : "positive"}
        />
      </div>

      <Card className="p-3">
        <div className="overflow-x-auto">
          <DataTable
            data={rows}
            columns={cols}
            loading={list.isLoading}
            error={list.error}
            onRetry={() => void list.refetch()}
            emptyText="لا صيرفات بعد — أضف صيرفة جديدة."
            searchable={true}
            pageSize={20}
          />
        </div>
      </Card>

      {(creating || editing) && (
        <ExchangeFormDialog
          editing={editing}
          onClose={() => { setCreating(false); setEditing(null); }}
          onSuccess={() => { setCreating(false); setEditing(null); void utils.exchange.list.invalidate(); }}
        />
      )}
    </div>
  );
}

function ExchangeFormDialog({
  editing,
  onClose,
  onSuccess,
}: {
  editing: ExchangeRow | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const isEdit = !!editing;
  const [name, setName] = useState(editing?.name ?? "");
  const [phone, setPhone] = useState(editing?.phone ?? "");
  const [legacyCode, setLegacyCode] = useState(editing?.legacyCode ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  // الرصيد الافتتاحي (إنشاء فقط) — المستخدم يُدخل مقداراً موجباً دائماً، والإشارة تُحدَّد عبر مفتاح لنا/علينا صريح.
  const [openIqd, setOpenIqd] = useState("");
  const [signIqd, setSignIqd] = useState<1 | -1>(1);
  const [openUsd, setOpenUsd] = useState("");
  const [signUsd, setSignUsd] = useState<1 | -1>(1);
  const [openRate, setOpenRate] = useState("");

  const create = trpc.exchange.create.useMutation({
    onSuccess: () => { notify.ok("أُضيفت الصيرفة"); onSuccess(); },
    onError: (e) => notify.err(e.message),
  });
  const update = trpc.exchange.update.useMutation({
    onSuccess: () => { notify.ok("حُفظت التعديلات"); onSuccess(); },
    onError: (e) => notify.err(e.message),
  });

  const submit = () => {
    if (!name.trim()) { notify.err("اسم الصيرفة مطلوب"); return; }
    if (isEdit && editing) {
      update.mutate({ id: editing.id, name: name.trim(), phone: phone || null, legacyCode: legacyCode || null, notes: notes || null });
    } else {
      create.mutate({
        name: name.trim(),
        phone: phone || null,
        legacyCode: legacyCode || null,
        notes: notes || null,
        openingBalanceIqd: openIqd ? (signIqd < 0 ? `-${openIqd}` : openIqd) : null,
        openingBalanceUsd: openUsd ? (signUsd < 0 ? `-${openUsd}` : openUsd) : null,
        openingUsdRate: openRate || null,
      });
    }
  };
  const pending = create.isPending || update.isPending;

  return (
    <div
      className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 flex items-center justify-center p-4"
      dir="rtl"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <Card
        role="dialog"
        aria-modal="true"
        aria-labelledby="exchange-account-dialog-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl p-5"
      >
        <h3 id="exchange-account-dialog-title" className="text-lg font-semibold mb-3">{isEdit ? "تعديل صيرفة" : "صيرفة جديدة"}</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="exch-acc-name" className="text-xs text-muted-foreground mb-1 block">اسم الصيرفة *</label>
            <Input id="exch-acc-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="مثال: صيرفة الرشيد" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">الهاتف</label>
            <IntlPhoneInput value={phone} onChange={setPhone} ariaLabel="رقم هاتف جهة الصرافة" />
          </div>
          <div>
            <label htmlFor="exch-acc-code" className="text-xs text-muted-foreground mb-1 block">الرمز القديم (اختياري)</label>
            <Input id="exch-acc-code" value={legacyCode} onChange={(e) => setLegacyCode(e.target.value)} />
          </div>
          <div>
            <label htmlFor="exch-acc-notes" className="text-xs text-muted-foreground mb-1 block">ملاحظات</label>
            <Input id="exch-acc-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>

          {!isEdit && (
            <>
              <div className="sm:col-span-2 mt-1 text-xs font-semibold text-muted-foreground border-t pt-2">
                رصيد افتتاحي (اختياري) — حدّد الاتجاه: «لنا» أموالنا لدى الصيرفة، «علينا» نحن مدينون لها
              </div>
              <div>
                <label htmlFor="exch-acc-open-iqd" className="text-xs text-muted-foreground mb-1 block">رصيد دينار افتتاحي</label>
                <div className="flex gap-2">
                  <MoneyInput id="exch-acc-open-iqd" ariaLabel="رصيد دينار افتتاحي" value={openIqd} onChange={setOpenIqd} placeholder="0.00" className="flex-1" />
                  <SignToggle value={signIqd} onChange={setSignIqd} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="exch-acc-open-usd" className="text-xs text-muted-foreground mb-1 block">رصيد دولار افتتاحي</label>
                  <div className="flex gap-2">
                    <MoneyInput id="exch-acc-open-usd" ariaLabel="رصيد دولار افتتاحي" value={openUsd} onChange={setOpenUsd} placeholder="0.00" className="flex-1" />
                    <SignToggle value={signUsd} onChange={setSignUsd} />
                  </div>
                </div>
                <div>
                  <label htmlFor="exch-acc-open-rate" className="text-xs text-muted-foreground mb-1 block">سعر كلفة الدولار</label>
                  <MoneyInput id="exch-acc-open-rate" ariaLabel="سعر كلفة الدولار" value={openRate} onChange={setOpenRate} decimals={4} placeholder="1450" />
                </div>
              </div>
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 mt-4">
          <Button variant="outline" onClick={onClose}>تراجع</Button>
          <Button onClick={submit} disabled={pending}>{pending ? "جارٍ…" : isEdit ? "حفظ" : "إضافة"}</Button>
        </div>
      </Card>
    </div>
  );
}

/** مفتاح ثنائي صريح لاتجاه الرصيد الافتتاحي — لنا (أخضر) أو علينا (أحمر)، بدل الاعتماد على إشارة سالبة مكتومة. */
function SignToggle({ value, onChange }: { value: 1 | -1; onChange: (v: 1 | -1) => void }) {
  return (
    <div
      role="radiogroup"
      aria-label="اتجاه الرصيد الافتتاحي"
      className="flex shrink-0 rounded-md border border-input overflow-hidden text-xs"
    >
      <button
        type="button"
        role="radio"
        aria-checked={value === 1}
        onClick={() => onChange(1)}
        className={`px-2.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${value === 1 ? "bg-[var(--sem-pos-bg)] text-money-positive font-semibold" : "text-muted-foreground hover:bg-muted"}`}
      >
        لنا
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={value === -1}
        onClick={() => onChange(-1)}
        className={`px-2.5 font-medium border-r border-input transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${value === -1 ? "bg-[var(--sem-neg-bg)] text-money-negative font-semibold" : "text-muted-foreground hover:bg-muted"}`}
      >
        علينا
      </button>
    </div>
  );
}
