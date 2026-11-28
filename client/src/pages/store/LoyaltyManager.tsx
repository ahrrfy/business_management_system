import { useEffect, useState } from "react";
import { Clock, Gift, Plus, Save, SlidersHorizontal, Star } from "lucide-react";

import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { AppSelect } from "@/components/ui/AppSelect";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Field } from "@/components/product/variantBits";
import { notify } from "@/lib/notify";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

type FormState = {
  id?: number;
  name: string;
  status: "DRAFT" | "ACTIVE" | "PAUSED";
  pointsPerIqd: string;
  iqdDiscountPerPoint: string;
  minRedeemPoints: string;
  maxRedeemPercent: string;
  expiresAfterDays: string;
};

type LedgerFilterType =
  | "ALL"
  | "ORDER_EARN"
  | "ORDER_REVERSE"
  | "REDEEM"
  | "ADJUSTMENT"
  | "EXPIRE";

const initial: FormState = {
  name: "برنامج ولاء مكتبة العربية",
  status: "DRAFT",
  pointsPerIqd: "0",
  iqdDiscountPerPoint: "0",
  minRedeemPoints: "0",
  maxRedeemPercent: "0",
  expiresAfterDays: "",
};

const STATUS_AR: Record<FormState["status"], string> = {
  DRAFT: "مسودة",
  ACTIVE: "نشط",
  PAUSED: "موقوف",
};

const ENTRY_TYPE_AR: Record<string, string> = {
  ORDER_EARN: "اكتساب طلب",
  ORDER_REVERSE: "استرداد مرتجع/تصحيح",
  REDEEM: "استبدال بقسيمة",
  ADJUSTMENT: "تسوية يدوية",
  MANUAL_ADJUST: "تسوية يدوية",
  EXPIRE: "انتهاء صلاحية",
};

/** صفُّ رصيد نقاط عميل — مشتقٌّ من عقد `storeAdmin.loyalty.overview`. */
type LoyaltyAccountRow =
  RouterOutputs["storeAdmin"]["loyalty"]["overview"]["accounts"][number];

/** صفُّ حركة في دفتر نقاط الولاء — مشتقٌّ من عقد `storeAdmin.loyalty.ledger`. */
type LoyaltyLedgerRow = RouterOutputs["storeAdmin"]["loyalty"]["ledger"][number];

const accountColumns: ColumnDef<LoyaltyAccountRow, unknown>[] = [
  {
    id: "customer",
    header: "العميل",
    accessorFn: (r) => r.customerName,
    cell: ({ row }) => <span className="font-medium">{row.original.customerName}</span>,
  },
  {
    id: "program",
    header: "البرنامج",
    accessorFn: (r) => r.programName,
    cell: ({ row }) => <span className="text-muted-foreground">{row.original.programName}</span>,
  },
  {
    id: "points",
    header: "الرصيد",
    // نصُّ العرض للنسخ، والفرز على القيمة الخامّ: الفرز النصّيّ يقرأ «1,000» أصغر من «900»
    // — والجدول كلّه «أعلى أرصدة» فترتيبه هو معناه.
    accessorFn: (r) => Number(r.pointsBalance).toLocaleString("en-US"),
    meta: { kind: "number" },
    sortDescFirst: true,
    sortingFn: (a, b) =>
      Number(a.original.pointsBalance ?? 0) - Number(b.original.pointsBalance ?? 0),
    cell: ({ row }) => (
      <span className="font-bold tabular-nums">
        {Number(row.original.pointsBalance).toLocaleString("en-US")}
      </span>
    ),
  },
];

const ledgerColumns: ColumnDef<LoyaltyLedgerRow, unknown>[] = [
  {
    id: "createdAt",
    header: "التاريخ",
    accessorFn: (r) => new Date(r.createdAt).toLocaleString("en-US"),
    cell: ({ row }) => (
      <span className="text-xs text-muted-foreground tabular-nums" dir="ltr">
        {new Date(row.original.createdAt).toLocaleString("en-US")}
      </span>
    ),
  },
  {
    id: "customer",
    header: "العميل",
    accessorFn: (r) => r.customerName,
    cell: ({ row }) => (
      <div>
        <div className="font-medium">{row.original.customerName}</div>
        {row.original.customerPhone && (
          <div className="text-xs text-muted-foreground tabular-nums" dir="ltr">
            {row.original.customerPhone}
          </div>
        )}
      </div>
    ),
  },
  {
    id: "entryType",
    header: "نوع الحركة",
    accessorFn: (r) => ENTRY_TYPE_AR[r.entryType] ?? r.entryType,
    cell: ({ row }) => (
      <Badge variant="secondary">
        {ENTRY_TYPE_AR[row.original.entryType] ?? row.original.entryType}
      </Badge>
    ),
  },
  {
    id: "orderNumber",
    header: "الطلب المرتبط",
    accessorFn: (r) => r.orderNumber ?? "—",
    cell: ({ row }) => (
      <span className="font-mono text-xs tabular-nums" dir="ltr">
        {row.original.orderNumber ?? "—"}
      </span>
    ),
  },
  {
    id: "pointsDelta",
    header: "التغيّر في النقاط",
    accessorFn: (r) => Number(r.pointsDelta).toLocaleString("en-US"),
    meta: { kind: "number" },
    sortingFn: (a, b) =>
      Number(a.original.pointsDelta ?? 0) - Number(b.original.pointsDelta ?? 0),
    cell: ({ row }) => {
      const numeric = Number(row.original.pointsDelta ?? 0);
      const toneStyle =
        numeric > 0
          ? { color: "var(--sem-pos)" }
          : numeric < 0
            ? { color: "var(--sem-neg)" }
            : undefined;
      return (
        <span className="font-bold tabular-nums" dir="ltr" style={toneStyle}>
          {numeric > 0 ? "+" : ""}
          {numeric.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}
        </span>
      );
    },
  },
  {
    id: "balanceAfter",
    header: "الرصيد بعد الحركة",
    accessorFn: (r) => Number(r.balanceAfter).toLocaleString("en-US"),
    meta: { kind: "number" },
    sortingFn: (a, b) =>
      Number(a.original.balanceAfter ?? 0) - Number(b.original.balanceAfter ?? 0),
    cell: ({ row }) => (
      <span className="font-medium tabular-nums" dir="ltr">
        {Number(row.original.balanceAfter).toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}
      </span>
    ),
  },
  {
    id: "note",
    header: "البيان",
    accessorFn: (r) => r.note ?? "—",
    cell: ({ row }) => (
      <span className="text-xs text-muted-foreground">{row.original.note ?? "—"}</span>
    ),
  },
];

export default function LoyaltyManager() {
  const utils = trpc.useUtils();
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilterType>("ALL");
  const programs = trpc.storeAdmin.loyalty.programs.useQuery();
  const overview = trpc.storeAdmin.loyalty.overview.useQuery();
  const ledger = trpc.storeAdmin.loyalty.ledger.useQuery({
    limit: 100,
    entryType: ledgerFilter === "ALL" ? undefined : ledgerFilter,
  });
  const [form, setForm] = useState<FormState>(initial);
  const [adjCustQuery, setAdjCustQuery] = useState("");
  const [adjCustomerId, setAdjCustomerId] = useState<number | null>(null);
  const [adjCustomerName, setAdjCustomerName] = useState("");
  const [adjDelta, setAdjDelta] = useState("");
  const [adjReason, setAdjReason] = useState("");
  const [adjReqKey, setAdjReqKey] = useState(() => `loy-adj-${Date.now()}`);

  const custSearchQ = trpc.customers.search.useQuery(
    { q: adjCustQuery.trim(), limit: 15, offset: 0 },
    { enabled: adjCustomerId == null && adjCustQuery.trim().length >= 2 },
  );

  const adjustPointsM = trpc.storeAdmin.loyalty.adjustPoints.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.storeAdmin.loyalty.overview.invalidate(),
        utils.storeAdmin.loyalty.ledger.invalidate(),
      ]);
      notify.ok("تم تسجيل تسوية النقاط اليدوية في الدفتر");
      setAdjDelta("");
      setAdjReason("");
      setAdjReqKey(`loy-adj-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    },
    onError: (err) => notify.err(err),
  });

  const sweepExpiredM = trpc.storeAdmin.loyalty.sweepExpired.useMutation({
    onSuccess: async (res) => {
      await Promise.all([
        utils.storeAdmin.loyalty.overview.invalidate(),
        utils.storeAdmin.loyalty.ledger.invalidate(),
      ]);
      notify.ok(
        res.expiredAccounts > 0
          ? `تم انهاء صلاحية ${res.expiredPoints} نقطة عبر ${res.expiredAccounts} حساب`
          : "لا توجد نقاط منتهية الصلاحية حاليا",
      );
    },
    onError: (err) => notify.err(err),
  });

  const save = trpc.storeAdmin.loyalty.saveProgram.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.storeAdmin.loyalty.programs.invalidate(),
        utils.storeAdmin.loyalty.overview.invalidate(),
        utils.storeAdmin.loyalty.ledger.invalidate(),
      ]);
      notify.ok("تم حفظ قواعد برنامج الولاء");
    },
    onError: (error) => notify.err(error),
  });
  useEffect(() => {
    if (!form.id && programs.data?.[0]) load(programs.data[0]);
  }, [programs.data]);
  const load = (program: NonNullable<typeof programs.data>[number]) =>
    setForm({
      id: program.id,
      name: program.name,
      status: program.status,
      pointsPerIqd: String(program.pointsPerIqd),
      iqdDiscountPerPoint: String(program.iqdDiscountPerPoint),
      minRedeemPoints: String(program.minRedeemPoints),
      maxRedeemPercent: String(program.maxRedeemPercent),
      expiresAfterDays:
        program.expiresAfterDays == null ? "" : String(program.expiresAfterDays),
    });
  const submit = () =>
    save.mutate({
      id: form.id,
      name: form.name.trim(),
      status: form.status,
      pointsPerIqd: form.pointsPerIqd,
      iqdDiscountPerPoint: form.iqdDiscountPerPoint,
      minRedeemPoints: Number(form.minRedeemPoints),
      maxRedeemPercent: Number(form.maxRedeemPercent),
      expiresAfterDays: form.expiresAfterDays ? Number(form.expiresAfterDays) : null,
    });
  return (
    <div className="max-w-7xl mx-auto space-y-4 pb-8">
      <PageHeader
        title="الولاء والنقاط"
        description="تحكم مركزي في قواعد كسب النقاط وتحويلها إلى خصم. لا يظهر أو يُصرف أي رصيد خارج قواعد الخادم."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={sweepExpiredM.isPending}
              onClick={() => sweepExpiredM.mutate()}
            >
              <Clock className="size-4" />
              {sweepExpiredM.isPending ? ACTION_LABELS.processing : "فحص انتهاء الصلاحية الان"}
            </Button>
            <Button variant="outline" onClick={() => setForm(initial)}>
              <Plus className="size-4" /> برنامج جديد
            </Button>
          </div>
        }
      />
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardContent className="pt-5">
            <div className="text-sm text-muted-foreground">برامج الولاء</div>
            <div className="mt-1 text-3xl font-bold tabular-nums">
              {(programs.data?.length ?? 0).toLocaleString("en-US")}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <div className="text-sm text-muted-foreground">رصيد النقاط الكلي</div>
            <div className="mt-1 text-3xl font-bold tabular-nums">
              {Number(overview.data?.totalPoints ?? 0).toLocaleString("en-US")}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5 flex items-center gap-3">
            <div className="rounded-xl bg-primary/10 p-3">
              <Gift className="size-6 text-primary" />
            </div>
            <p className="text-sm text-muted-foreground">
              تمنح النقاط فقط عند تسليم الطلب على صافي البضاعة، وتُعكس تناسبياً عند المرتجعات، وبسجل لا يقبل التعديل.
            </p>
          </CardContent>
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-[1.25fr_.75fr]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">قواعد البرنامج</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2">
            <Field label="اسم البرنامج" required className="md:col-span-2">
              <Input
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
              />
            </Field>
            <Field label="الحالة">
              <AppSelect
                value={form.status}
                onValueChange={(value) =>
                  setForm({ ...form, status: value as FormState["status"] })
                }
              >
                <option value="DRAFT">مسودة</option>
                <option value="ACTIVE">نشط</option>
                <option value="PAUSED">موقوف</option>
              </AppSelect>
            </Field>
            <Field label="نقاط لكل دينار">
              <Input
                dir="ltr"
                inputMode="decimal"
                value={form.pointsPerIqd}
                onChange={(event) =>
                  setForm({ ...form, pointsPerIqd: event.target.value })
                }
              />
            </Field>
            <Field label="قيمة الخصم لكل نقطة (د.ع)">
              <Input
                dir="ltr"
                inputMode="decimal"
                value={form.iqdDiscountPerPoint}
                onChange={(event) =>
                  setForm({ ...form, iqdDiscountPerPoint: event.target.value })
                }
              />
            </Field>
            <Field label="أدنى نقاط للاستبدال">
              <Input
                dir="ltr"
                inputMode="numeric"
                value={form.minRedeemPoints}
                onChange={(event) =>
                  setForm({ ...form, minRedeemPoints: event.target.value })
                }
              />
            </Field>
            <Field label="أعلى نسبة خصم للطلب">
              <Input
                dir="ltr"
                inputMode="numeric"
                value={form.maxRedeemPercent}
                onChange={(event) =>
                  setForm({ ...form, maxRedeemPercent: event.target.value })
                }
              />
            </Field>
            <Field label="انتهاء النقاط بعد (يوم)">
              <Input
                dir="ltr"
                inputMode="numeric"
                placeholder="بدون انتهاء"
                value={form.expiresAfterDays}
                onChange={(event) =>
                  setForm({ ...form, expiresAfterDays: event.target.value })
                }
              />
            </Field>
            <div className="md:col-span-2 rounded-lg bg-muted p-3 text-sm text-muted-foreground">
              المعادلة تُطبق عند التسليم فقط. إدارة الخصومات داخل الخادم، لذلك لا يستطيع التطبيق أو العميل فرض قيمة نقاط أو خصم غير مستحق.
            </div>
            <div className="md:col-span-2 flex justify-end">
              <Button disabled={save.isPending || !form.name.trim()} onClick={submit}>
                <Save className="size-4" />
                {save.isPending ? ACTION_LABELS.saving : "حفظ قواعد الولاء"}
              </Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">البرامج الحالية</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {(programs.data ?? []).map((program) => (
              <button
                key={program.id}
                type="button"
                onClick={() => load(program)}
                className={`w-full rounded-lg border p-3 text-right transition ${form.id === program.id ? "border-primary bg-primary/5" : "hover:bg-muted/50"}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <b>{program.name}</b>
                  <Badge>{STATUS_AR[program.status]}</Badge>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {Number(program.pointsPerIqd).toLocaleString("en-US")} نقطة/د.ع · حد الاستبدال{" "}
                  {Number(program.minRedeemPoints).toLocaleString("en-US")}
                </div>
              </button>
            ))}
            {!programs.isLoading && !programs.data?.length && (
              <div className="py-10 text-center text-sm text-muted-foreground">
                <Star className="mx-auto mb-2 size-6" />
                أنشئ برنامجاً ثم راجعه قبل تفعيله.
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <SlidersHorizontal className="size-4" />
            تسوية رصيد نقاط يدوية (موثقة في الدفتر)
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-4 items-end">
          <div className="space-y-1.5 md:col-span-1">
            <label className="text-xs text-muted-foreground">العميل</label>
            {adjCustomerId != null ? (
              <div className="flex h-9 items-center justify-between rounded-md border bg-muted/40 px-2.5 text-xs">
                <span className="truncate font-semibold">{adjCustomerName} (#{adjCustomerId})</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs"
                  onClick={() => {
                    setAdjCustomerId(null);
                    setAdjCustomerName("");
                  }}
                >
                  تغيير
                </Button>
              </div>
            ) : (
              <div className="relative">
                <UnifiedSearchInput
                  barcode={false}
                  debounceMs={0}
                  value={adjCustQuery}
                  onChange={setAdjCustQuery}
                  placeholder="ابحث باسم العميل او هاتفه..."
                />
                {adjCustQuery.trim().length >= 2 && (custSearchQ.data?.rows?.length ?? 0) > 0 && (
                  <div className="absolute z-20 mt-1 max-h-44 w-full overflow-auto rounded-md border bg-popover shadow-md">
                    {(custSearchQ.data?.rows ?? []).map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="block w-full border-b px-3 py-1.5 text-right text-xs last:border-0 hover:bg-muted"
                        onClick={() => {
                          setAdjCustomerId(Number(c.id));
                          setAdjCustomerName(c.name);
                          setAdjCustQuery("");
                        }}
                      >
                        {c.name} {c.phone ? `— ${c.phone}` : ""}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <Field label="مقدار التعديل (+ اضافة / - خصم)">
            <Input
              dir="ltr"
              inputMode="decimal"
              placeholder="مثال: 100 او -50"
              value={adjDelta}
              onChange={(e) => setAdjDelta(e.target.value)}
            />
          </Field>
          <Field label="سبب التسوية التدقيقي">
            <Input
              maxLength={200}
              placeholder="مثال: تعويض خدمة عملاء معتمد"
              value={adjReason}
              onChange={(e) => setAdjReason(e.target.value)}
            />
          </Field>
          <Button
            type="button"
            disabled={
              adjustPointsM.isPending ||
              adjCustomerId == null ||
              !adjDelta.trim() ||
              Number(adjDelta) === 0 ||
              adjReason.trim().length < 4
            }
            onClick={() => {
              if (adjCustomerId == null) return;
              adjustPointsM.mutate({
                customerId: adjCustomerId,
                programId: form.id,
                pointsDelta: adjDelta.trim(),
                reason: adjReason.trim(),
                idempotencyKey: adjReqKey,
              });
            }}
          >
            {adjustPointsM.isPending ? ACTION_LABELS.saving : "تنفيذ التسوية"}
          </Button>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">أعلى أرصدة العملاء</CardTitle>
        </CardHeader>
        <CardContent>
          <DataTable<LoyaltyAccountRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={accountColumns}
            data={overview.data?.accounts ?? []}
            loading={overview.isLoading}
            errorState={{
              isError: overview.isError,
              message: overview.error?.message,
              onRetry: () => overview.refetch(),
            }}
            emptyText="لا توجد أرصدة نقاط بعد."
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">سجل حركات نقاط الولاء</CardTitle>
          <div className="w-52">
            <AppSelect
              value={ledgerFilter}
              onValueChange={(value) => setLedgerFilter(value as LedgerFilterType)}
            >
              <option value="ALL">كل الحركات</option>
              <option value="ORDER_EARN">اكتساب طلب</option>
              <option value="ORDER_REVERSE">استرداد مرتجع/تصحيح</option>
              <option value="REDEEM">استبدال بقسيمة</option>
              <option value="ADJUSTMENT">تسوية يدوية</option>
              <option value="EXPIRE">انتهاء صلاحية</option>
            </AppSelect>
          </div>
        </CardHeader>
        <CardContent>
          <DataTable<LoyaltyLedgerRow>
            embedded
            searchable
            searchPlaceholder="ابحث بالعميل أو رقم الطلب أو البيان..."
            bounded={false}
            pageSize={25}
            columns={ledgerColumns}
            data={ledger.data ?? []}
            loading={ledger.isLoading}
            errorState={{
              isError: ledger.isError,
              message: ledger.error?.message,
              onRetry: () => ledger.refetch(),
            }}
            emptyText="لا توجد حركات مسجلة في دفتر الولاء بعد."
          />
        </CardContent>
      </Card>
    </div>
  );
}
