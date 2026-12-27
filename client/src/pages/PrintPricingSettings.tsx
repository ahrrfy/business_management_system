// إعدادات تسعير الطباعة الرقمية — يملؤها المدير (تبويب managerOnly في PrintHub + الخادم
// managerProcedure). خمسة أقسام: الإعدادات العامّة (وضع/هامش/تجهيز) + أسعار الوجه (مقاس×نمط) +
// الورق المميّز + الوسائط العريضة + خيارات التشطيب. كل حقل ماليّ عبر MoneyInput (قيمة خام للإرسال).
import { useEffect, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Link } from "wouter";
import { Plus, Trash2, Edit3, X, Check, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { RowActions } from "@/components/list/RowActions";
import { MoneyInput } from "@/components/form/MoneyInput";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { formatIqd } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import {
  COLOR_MODE_AR,
  COLOR_MODES,
  FINISHING_UNIT_AR,
  FINISHING_UNITS,
  PAPER_SIZES,
  PAPER_UPCHARGE_UNIT_AR,
  PAPER_UPCHARGE_UNITS,
  PRICING_MODE_AR,
  PRICING_MODES,
  type ColorMode,
  type FinishingUnit,
  type PaperSizeCode,
  type PaperUpchargeUnit,
  type PricingMode,
} from "@shared/printPricing";
import { selectClsFull } from "@/lib/ui/formStyles";
import { ACTION_LABELS } from "@shared/actionLabels";


const sizeLabel = (c: string) => PAPER_SIZES.find((s) => s.code === c)?.label ?? c;

export default function PrintPricingSettings() {
  const utils = trpc.useUtils();
  const bundle = trpc.printPricing.settings.useQuery();
  const invalidate = () => utils.printPricing.settings.invalidate();

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="إعدادات تسعير الطباعة"
        icon={<SlidersHorizontal aria-hidden className="size-4 text-primary" />}
        description="ضبط أسعار الأوجه والوسائط العريضة وخيارات التشطيب المعتمدة في الحاسبة."
        actions={
          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/print-studio">استوديو قوالب الطباعة</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href="/work-orders?tab=print-pricing">→ الحاسبة</Link>
            </Button>
          </div>
        }
      />

      {bundle.isLoading ? (
        <Card><CardContent className="p-4 text-center text-muted-foreground">{ACTION_LABELS.loading}</CardContent></Card>
      ) : bundle.isError ? (
        <Card><CardContent className="p-4 text-center text-[var(--sem-warn)]">{bundle.error?.message}</CardContent></Card>
      ) : (
        <>
          <GeneralSettings settings={bundle.data!.settings} onSaved={invalidate} />
          <FacePricesSection rows={bundle.data!.facePrices} onChanged={invalidate} />
          <PaperUpchargesSection rows={bundle.data!.paperUpcharges} onChanged={invalidate} />
          <WideMediaSection rows={bundle.data!.wideMedia} onChanged={invalidate} />
          <FinishingSection rows={bundle.data!.finishings} onChanged={invalidate} />
        </>
      )}
    </div>
  );
}

// ─── الإعدادات العامّة ───────────────────────────────────────────────────────
function GeneralSettings({
  settings,
  onSaved,
}: {
  settings: { pricingMode: PricingMode; defaultMarginPercent: string; setupFee: string };
  onSaved: () => Promise<unknown>;
}) {
  const [form, setForm] = useState<typeof settings | null>(null);
  useEffect(() => {
    if (!form) setForm(settings);
  }, [settings, form]);

  const save = trpc.printPricing.updateSettings.useMutation({
    onSuccess: async () => {
      await onSaved();
      notify.ok("حُفظت الإعدادات العامّة");
    },
    onError: (e) => notify.err(e),
  });

  if (!form) return null;
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm font-bold">الإعدادات العامّة</CardTitle></CardHeader>
      <CardContent className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="pps-pricing-mode">وضع التسعير</Label>
          <AppSelect
            id="pps-pricing-mode"
            aria-label="وضع التسعير"
            className="h-8"
            value={form.pricingMode}
            onValueChange={(next) => setForm({ ...form, pricingMode: next as PricingMode })}
          >
            {PRICING_MODES.map((m) => (
              <option key={m} value={m}>{PRICING_MODE_AR[m]}</option>
            ))}
          </AppSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="pps-default-margin">نسبة الهامش الافتراضية ٪</Label>
          <Input
            id="pps-default-margin"
            inputMode="decimal"
            value={form.defaultMarginPercent}
            onChange={(e) => setForm({ ...form, defaultMarginPercent: e.target.value.replace(/[^\d.]/g, "") })}
            disabled={form.pricingMode === "DIRECT"}
            placeholder="0"
          />
          {form.pricingMode === "DIRECT" && (
            <p className="text-xs text-muted-foreground">الوضع المباشر: الأسعار المضبوطة هي سعر البيع (بلا هامش).</p>
          )}
        </div>
        <div className="space-y-1">
          <Label>رسم التجهيز/التصميم</Label>
          <MoneyInput value={form.setupFee} onChange={(v) => setForm({ ...form, setupFee: v })} ariaLabel="رسم التجهيز" />
        </div>
        <div className="sm:col-span-3">
          <Button
            size="sm"
            onClick={() => save.mutate({ pricingMode: form.pricingMode, defaultMarginPercent: form.defaultMarginPercent || "0", setupFee: form.setupFee || "0" })}
            disabled={save.isPending}
            className="bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos)]/90"
          >
            حفظ الإعدادات العامّة
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ─── أسعار الوجه (المقاس × النمط) ────────────────────────────────────────────
/** صفّ سعر وجهٍ مطبوع (مقاس × نمط). */
type FacePriceRow = { id: number; paperSize: PaperSizeCode; colorMode: ColorMode; pricePerFace: string };

function FacePricesSection({
  rows,
  onChanged,
}: {
  rows: FacePriceRow[];
  onChanged: () => Promise<unknown>;
}) {
  const [size, setSize] = useState<PaperSizeCode>("A4");
  const [mode, setMode] = useState<ColorMode>("COLOR");
  const [price, setPrice] = useState("");

  const upsert = trpc.printPricing.upsertFacePrice.useMutation({
    onSuccess: async () => {
      await onChanged();
      setPrice("");
      notify.ok("حُفظ سعر الوجه");
    },
    onError: (e) => notify.err(e),
  });
  const del = trpc.printPricing.deleteFacePrice.useMutation({
    onSuccess: async () => {
      await onChanged();
      notify.ok("حُذف السعر");
    },
    onError: (e) => notify.err(e),
  });

  function submit() {
    if (!price || !/[1-9]/.test(price)) {
      notify.err("أدخل سعر وجهٍ موجباً");
      return;
    }
    upsert.mutate({ paperSize: size, colorMode: mode, pricePerFace: price });
  }

  async function remove(id: number, label: string) {
    if (!(await confirm({ variant: "warning", title: "حذف السعر", description: `سيُلغى تسعير ${label}.`, confirmText: "حذف" }))) return;
    del.mutate({ id });
  }

  const faceColumns: ColumnDef<FacePriceRow, unknown>[] = [
    { id: "paperSize", header: "المقاس", accessorFn: (r) => sizeLabel(r.paperSize), cell: ({ row }) => sizeLabel(row.original.paperSize) },
    { id: "colorMode", header: "النمط", accessorFn: (r) => COLOR_MODE_AR[r.colorMode], cell: ({ row }) => COLOR_MODE_AR[row.original.colorMode] },
    {
      id: "pricePerFace",
      header: "سعر الوجه",
      accessorFn: (r) => formatIqd(r.pricePerFace),
      meta: { kind: "money" },
      cell: ({ row }) => formatIqd(row.original.pricePerFace),
    },
    {
      id: "actions",
      header: "حذف",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          mode="inline"
          actions={[{
            key: "delete",
            kind: "delete",
            label: "حذف",
            icon: Trash2,
            variant: "destructive",
            gate: { managerOnly: true },
            onSelect: () => void remove(row.original.id, `${sizeLabel(row.original.paperSize)} / ${COLOR_MODE_AR[row.original.colorMode]}`),
          }]}
        />
      ),
    },
  ];

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-bold">أسعار الوجه المطبوع (الورق مشمول)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
          <AppSelect className="h-8" value={mode} onValueChange={(next) => setMode(next as ColorMode)} aria-label="النمط">
            {COLOR_MODES.map((m) => <option key={m} value={m}>{COLOR_MODE_AR[m]}</option>)}
          </AppSelect>
          <AppSelect className="h-8" value={size} onValueChange={(next) => setSize(next as PaperSizeCode)} aria-label="المقاس">
            {PAPER_SIZES.map((s) => <option key={s.code} value={s.code}>{s.label}</option>)}
          </AppSelect>
          <MoneyInput value={price} onChange={setPrice} ariaLabel="سعر الوجه" placeholder="سعر الوجه" />
          <Button size="sm" onClick={submit} disabled={upsert.isPending} className="bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos)]/90">
            <Plus aria-hidden className="size-3.5 ms-1" /> حفظ السعر
          </Button>
        </div>

        {/* مُضمَّن في بطاقةٍ تحمل عنوان القسم ⇒ بلا شريط حالةٍ ولا بحثٍ ولا ترقيم. */}
        <DataTable<FacePriceRow>
          embedded
          searchable={false}
          bounded={false}
          pageSize={Infinity}
          columns={faceColumns}
          data={rows}
          emptyText="لا أسعار وجه مضبوطة بعد — أضِف المقاسات التي تستعملها."
        />
      </CardContent>
    </Card>
  );
}

// ─── قسم قائمة عامّ (ورق مميّز / وسائط / تشطيب) ───────────────────────────────
interface ManagedRow {
  id: number;
  name: string;
  unit?: string;
  money: string;
  isActive: boolean;
}
function ManagedListSection({
  title,
  description,
  rows,
  moneyLabel,
  unitOptions,
  unitLabel,
  onCreate,
  onUpdate,
  busy,
}: {
  title: string;
  description: string;
  rows: ManagedRow[];
  moneyLabel: string;
  /** خيارات الوحدة (إن وُجدت) — {value,label}. */
  unitOptions?: { value: string; label: string }[];
  unitLabel?: string;
  onCreate: (v: { name: string; unit?: string; money: string }) => void;
  onUpdate: (v: { id: number; name?: string; unit?: string; money?: string; isActive?: boolean }) => void;
  busy: boolean;
}) {
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [unit, setUnit] = useState(unitOptions?.[0]?.value ?? "");
  const [money, setMoney] = useState("");

  function reset() {
    setEditingId(null);
    setName("");
    setUnit(unitOptions?.[0]?.value ?? "");
    setMoney("");
  }
  function startEdit(r: ManagedRow) {
    setEditingId(r.id);
    setName(r.name);
    setUnit(r.unit ?? unitOptions?.[0]?.value ?? "");
    setMoney(r.money);
  }
  function submit() {
    if (!name.trim()) {
      notify.err("الاسم مطلوب");
      return;
    }
    if (!money || !/[1-9]/.test(money)) {
      notify.err(`أدخل ${moneyLabel} موجباً`);
      return;
    }
    if (editingId != null) {
      onUpdate({ id: editingId, name: name.trim(), unit: unitOptions ? unit : undefined, money });
    } else {
      onCreate({ name: name.trim(), unit: unitOptions ? unit : undefined, money });
    }
    reset();
  }

  // عمود الوحدة مشروطٌ بوجود خيارات وحدة — كما كان الجدول الخامّ.
  const managedColumns: ColumnDef<ManagedRow, unknown>[] = [
    {
      id: "name",
      header: "الاسم",
      accessorFn: (r) => r.name,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    ...(unitOptions
      ? [{
          id: "unit",
          header: unitLabel ?? "الوحدة",
          accessorFn: (r: ManagedRow) => unitOptions.find((u) => u.value === r.unit)?.label ?? r.unit ?? "",
          cell: ({ row }) => unitOptions.find((u) => u.value === row.original.unit)?.label ?? row.original.unit,
        } as ColumnDef<ManagedRow, unknown>]
      : []),
    {
      id: "money",
      header: moneyLabel,
      accessorFn: (r) => formatIqd(r.money),
      meta: { kind: "money" },
      cell: ({ row }) => formatIqd(row.original.money),
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (r) => (r.isActive ? "فعّال" : "معطّل"),
      meta: { kind: "status" },
      cell: ({ row }) => <span className="text-xs">{row.original.isActive ? "فعّال" : "معطّل"}</span>,
    },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          mode="inline"
          actions={[
            { key: "edit", kind: "edit", label: "تعديل", icon: Edit3, gate: { managerOnly: true }, onSelect: () => startEdit(row.original) },
            {
              key: "toggle",
              kind: "approve",
              label: row.original.isActive ? "تعطيل" : "تفعيل",
              gate: { managerOnly: true },
              // تبديلُ التفعيل يحفظ الإعداد على الخادم، فحالةُ الانتظار هنا حفظٌ لا تحميل.
              disabled: busy,
              disabledReason: ACTION_LABELS.saving,
              onSelect: () => onUpdate({ id: row.original.id, isActive: !row.original.isActive }),
            },
          ]}
        />
      ),
    },
  ];

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{title}</CardTitle>
        <p className="text-xs text-muted-foreground">{description}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className={`grid grid-cols-1 gap-2 ${unitOptions ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
          <Input aria-label={`${title} — الاسم`} value={name} onChange={(e) => setName(e.target.value)} placeholder="الاسم" />
          {unitOptions && (
            <AppSelect className="h-9" value={unit} onValueChange={(next) => setUnit(next)} aria-label={unitLabel}>
              {unitOptions.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
            </AppSelect>
          )}
          <MoneyInput value={money} onChange={setMoney} ariaLabel={moneyLabel} placeholder={moneyLabel} />
          <div className="flex gap-1">
            <Button onClick={submit} disabled={busy} className="flex-1 bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos)]/90">
              {editingId != null ? <><Check aria-hidden className="size-4 ms-1" /> حفظ</> : <><Plus aria-hidden className="size-4 ms-1" /> إضافة</>}
            </Button>
            {editingId != null && (
              <Button type="button" variant="outline" aria-label="إلغاء التعديل" onClick={reset} title="إلغاء"><X aria-hidden className="size-4" /></Button>
            )}
          </div>
        </div>

        {/* مُضمَّن في بطاقةٍ تحمل عنوان القسم ⇒ بلا شريط حالةٍ ولا بحثٍ ولا ترقيم. */}
        <DataTable<ManagedRow>
          embedded
          searchable={false}
          bounded={false}
          pageSize={Infinity}
          columns={managedColumns}
          data={rows}
          getRowClassName={(r) => (r.isActive ? undefined : "opacity-60")}
          emptyText="لا عناصر بعد."
        />
      </CardContent>
    </Card>
  );
}

function PaperUpchargesSection({
  rows,
  onChanged,
}: {
  rows: { id: number; name: string; unit: PaperUpchargeUnit; upcharge: string; isActive: boolean }[];
  onChanged: () => Promise<unknown>;
}) {
  const create = trpc.printPricing.createPaperUpcharge.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("أُضيف الورق المميّز"); },
    onError: (e) => notify.err(e),
  });
  const update = trpc.printPricing.updatePaperUpcharge.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("حُدّث الورق"); },
    onError: (e) => notify.err(e),
  });
  return (
    <ManagedListSection
      title="الورق المميّز (اختياريّ)"
      description="ورقٌ خاصّ (كوشيه/لاصق/شفاف…) بزيادةٍ فوق سعر الوجه القياسيّ — لكل وجه أو ورقة."
      rows={rows.map((r) => ({ id: r.id, name: r.name, unit: r.unit, money: r.upcharge, isActive: r.isActive }))}
      moneyLabel="الزيادة"
      unitLabel="الوحدة"
      unitOptions={PAPER_UPCHARGE_UNITS.map((u) => ({ value: u, label: PAPER_UPCHARGE_UNIT_AR[u] }))}
      onCreate={(v) => create.mutate({ name: v.name, unit: v.unit as PaperUpchargeUnit, upcharge: v.money })}
      onUpdate={(v) =>
        update.mutate({ id: v.id, name: v.name, unit: v.unit as PaperUpchargeUnit | undefined, upcharge: v.money, isActive: v.isActive })
      }
      busy={create.isPending || update.isPending}
    />
  );
}

function WideMediaSection({
  rows,
  onChanged,
}: {
  rows: { id: number; name: string; pricePerSqm: string; isActive: boolean }[];
  onChanged: () => Promise<unknown>;
}) {
  const create = trpc.printPricing.createWideMedia.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("أُضيف الوسيط"); },
    onError: (e) => notify.err(e),
  });
  const update = trpc.printPricing.updateWideMedia.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("حُدّث الوسيط"); },
    onError: (e) => notify.err(e),
  });
  return (
    <ManagedListSection
      title="الوسائط العريضة (فلكس)"
      description="أنواع الطباعة العريضة (فلكس/استيكر/فينيل…) — سعرٌ لكل متر مربّع."
      rows={rows.map((r) => ({ id: r.id, name: r.name, money: r.pricePerSqm, isActive: r.isActive }))}
      moneyLabel="سعر المتر²"
      onCreate={(v) => create.mutate({ name: v.name, pricePerSqm: v.money })}
      onUpdate={(v) => update.mutate({ id: v.id, name: v.name, pricePerSqm: v.money, isActive: v.isActive })}
      busy={create.isPending || update.isPending}
    />
  );
}

function FinishingSection({
  rows,
  onChanged,
}: {
  rows: { id: number; name: string; unit: FinishingUnit; price: string; isActive: boolean }[];
  onChanged: () => Promise<unknown>;
}) {
  const create = trpc.printPricing.createFinishing.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("أُضيف خيار التشطيب"); },
    onError: (e) => notify.err(e),
  });
  const update = trpc.printPricing.updateFinishing.useMutation({
    onSuccess: async () => { await onChanged(); notify.ok("حُدّث الخيار"); },
    onError: (e) => notify.err(e),
  });
  return (
    <ManagedListSection
      title="خيارات التشطيب"
      description="تغليف/تجليد/قصّ/طيّ… — سعرٌ لكل نسخة أو لكل شغلة."
      rows={rows.map((r) => ({ id: r.id, name: r.name, unit: r.unit, money: r.price, isActive: r.isActive }))}
      moneyLabel="السعر"
      unitLabel="الوحدة"
      unitOptions={FINISHING_UNITS.map((u) => ({ value: u, label: FINISHING_UNIT_AR[u] }))}
      onCreate={(v) => create.mutate({ name: v.name, unit: v.unit as FinishingUnit, price: v.money })}
      onUpdate={(v) =>
        update.mutate({ id: v.id, name: v.name, unit: v.unit as FinishingUnit | undefined, price: v.money, isActive: v.isActive })
      }
      busy={create.isPending || update.isPending}
    />
  );
}
