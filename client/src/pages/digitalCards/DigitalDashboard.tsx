import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
// داشبورد البطاقات الرقمية (ش١١). كل الأرقام مُجمَّعة خادمياً على فترة **نصف مفتوحة**،
// والحصة/الربح يظهران فقط لمن يملك رؤية التكلفة (الخادم يُصفّرهما لغيره — لا إخفاء بالعرض).
import { PageHeader } from "@/components/PageHeader";
import { StatCard } from "@/components/StatCard";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { AppSelect } from "@/components/ui/AppSelect";

import { Input } from "@/components/ui/input";
import { fmtAr } from "@/lib/money";
import { RowActions } from "@/components/list/RowActions";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { digitalSaleIntentStatusLabel } from "@shared/digitalSaleIntentStatus";
import { AlertTriangle, CreditCard, Printer, TrendingUp, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { notify } from "@/lib/notify";
import { useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";

const selectCls = "flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-sm";

/** يوم بصيغة YYYY-MM-DD بتوقيت بغداد مع إزاحة أيام. */
function dayOffset(days: number): string {
  const baghdadToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const d = new Date(`${baghdadToday}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** اليوم التالي (UTC تقويمياً) — يحوّل تاريخاً مُختاراً كنهايةٍ **شاملة** إلى الصيغة نصف
 *  المفتوحة [from, to) التي تتوقّعها كل نقاط هذا الداشبورد (انظر §٩.٤ أعلى الخدمة). */
function nextDayUtc(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const RANGES = [
  { key: "today", label: "اليوم" },
  { key: "week", label: "7 أيام" },
  { key: "month", label: "30 يوماً" },
  { key: "custom", label: "مدى مخصّص" },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];

// موجة D6 (٢/٩/٢٦) — قاموسان يبقيان محلّيَّين **بقياسٍ لا بإهمال**، لأنّ توحيدهما يمسّ
// شاشاتٍ تملكها موجاتٌ أخرى الآن:
//   · `MODE_LABEL` (نمط تسوية المزوّد) مكرَّرٌ حرفياً في
//     `client/src/components/digitalCards/InvoiceDigitalCards.tsx` (SETTLEMENT)، وبصيغةٍ
//     شارحةٍ أطول في `DigitalProviders.tsx` (SETTLEMENT_MODE).
//   · `AVAIL_LABEL` (جاهزيّة البيع) **منحرفٌ فعلاً** عن منتقي الكاشير: هناك «لا سعر منشور»
//     و«السعر يحتاج تحديثاً» ([DigitalCardsPickerDialog.tsx:593])، وهنا الصيغتان الأطول.
//     ونوعا الخادم مختلفا السعة: `DigitalSaleReadiness` (٧ قيم) مقابل `CardAvailability` (٣).
// ⇒ المصدرُ المشترك لهذين قرارُ مالك شريحة البطاقات الرقميّة، لا قرارُ موجةٍ لا تملك شاشتيهما.
const MODE_LABEL: Record<string, string> = { PREPAID: "مسبق الدفع", POSTPAID: "آجل" };
const AVAIL_LABEL: Record<string, string> = {
  NO_PRICE: "لم يُنشر سعر البيع",
  STALE_PRICE: "سعر البيع يحتاج تحديثاً",
  NO_WALLET: "لم تُربط بمحفظة المزوّد",
  WALLET_MISMATCH: "المحفظة مرتبطة بمزوّد أو فرع آخر",
  WALLET_INACTIVE: "محفظة المزوّد معطّلة",
  INSUFFICIENT_BALANCE: "رصيد المزوّد لا يكفي لبيع كرت واحد",
};

/** الخصائص المشتركة لجداول اللوحة: مُضمَّنة في بطاقةٍ تحمل عنوانَها وإجماليَّها. */
const PANEL_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: Infinity } as const;

type TopColumn = ColumnDef<NonNullable<RouterOutputs["digitalCards"]["dashboard"]["topOfferings"]>[number], unknown>;
type ModeColumn = ColumnDef<NonNullable<RouterOutputs["digitalCards"]["dashboard"]["summary"]["byMode"]>[number], unknown>;

export default function DigitalDashboard() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const [, navigate] = useLocation();
  const readinessCardRef = useRef<HTMLDivElement>(null);
  const me = trpc.auth.me.useQuery();
  // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يختاران فرعاً (owner مُطبَّع ⇒ admin).
  const canPickBranch = me.data?.role === "admin";
  const branches = digitalAccess.query("branches.list", trpc.branches.list.useQuery(undefined, { enabled: digitalAccess.can("branches.list") && (canPickBranch) }));

  const [range, setRange] = useState<RangeKey>("today");
  // مدى مخصّص: الحقلان يُدخَلان بمعنى «شامل» (نمط PeriodFilter) — يُحوَّل customTo إلى اليوم
  // التالي عند البناء كي يطابق الفترة نصف المفتوحة [from, to) في كل نقاط هذا الداشبورد.
  const [customFrom, setCustomFrom] = useState(() => dayOffset(-6));
  const [customTo, setCustomTo] = useState(() => dayOffset(0));
  const [branchId, setBranchId] = useState<number | "" | null>(null);

  // مدير الفرع يرى فرعه فوراً؛ لا نعرض له «كل الفروع» بينما الخادم يفرض فرعه في الخلفية.


  const validRange = range !== "custom" || (!!customFrom && !!customTo && customFrom <= customTo);
  const period = useMemo(() => {
    if (range === "today") return { from: dayOffset(0), to: dayOffset(1) };
    if (range === "week") return { from: dayOffset(-6), to: dayOffset(1) };
    if (range === "month") return { from: dayOffset(-29), to: dayOffset(1) };
    return validRange ? { from: customFrom, to: nextDayUtc(customTo) } : { from: dayOffset(0), to: dayOffset(1) };
  }, [range, customFrom, customTo, validRange]);

  const selectedBranch = branchId ?? (me.data?.branchId != null ? Number(me.data.branchId) : "");
  const branchArg = canPickBranch ? (selectedBranch === "" ? undefined : selectedBranch)
    : me.data?.branchId != null ? Number(me.data.branchId) : undefined;

  const summary = digitalAccess.query("digitalCards.dashboard.summary", trpc.digitalCards.dashboard.summary.useQuery({ ...period, branchId: branchArg }, { enabled: validRange && digitalAccess.can("digitalCards.dashboard.summary") }));
  const balances = digitalAccess.query("digitalCards.dashboard.providerBalances", trpc.digitalCards.dashboard.providerBalances.useQuery({ branchId: branchArg }, { enabled: digitalAccess.can("digitalCards.dashboard.providerBalances") }));
  const dues = digitalAccess.query("digitalCards.dashboard.postpaidDues", trpc.digitalCards.dashboard.postpaidDues.useQuery({ branchId: branchArg }, { enabled: digitalAccess.can("digitalCards.dashboard.postpaidDues") }));
  const health = digitalAccess.query("digitalCards.dashboard.priceHealth", trpc.digitalCards.dashboard.priceHealth.useQuery({ branchId: branchArg }, { enabled: digitalAccess.can("digitalCards.dashboard.priceHealth") }));
  const pending = digitalAccess.query("digitalCards.dashboard.pendingExecutions", trpc.digitalCards.dashboard.pendingExecutions.useQuery({ branchId: branchArg }, { enabled: digitalAccess.can("digitalCards.dashboard.pendingExecutions") }));
  const top = digitalAccess.query("digitalCards.dashboard.topOfferings", trpc.digitalCards.dashboard.topOfferings.useQuery({ ...period, branchId: branchArg, limit: 8 }, { enabled: validRange && digitalAccess.can("digitalCards.dashboard.topOfferings") }));
  const recon = digitalAccess.query("digitalCards.dashboard.reconciliationStatus", trpc.digitalCards.dashboard.reconciliationStatus.useQuery({ ...period, branchId: branchArg }, { enabled: validRange && digitalAccess.can("digitalCards.dashboard.reconciliationStatus") }));

  const s = validRange ? summary.data : undefined;
  const showCost = digitalAccess.costVisible(s?.profit != null) && s?.profit != null;

  return (
    <div className="space-y-4">
      <PageHeader
        title="جاهزية بيع البطاقات والاشتراكات"
        description="متابعة جاهزية البطاقات للبيع والمبيعات اليومية وأرصدة الأجهزة."
        actions={
          <div className="flex flex-wrap items-end gap-2">
            {canPickBranch && (
              <AppSelect
                value={String(selectedBranch)}
                onValueChange={(v) => setBranchId(v ? Number(v) : "")}
                aria-label="الفرع"
                className="w-40"
              >
                <option value="">— كل الفروع —</option>
                {(branches.data ?? []).map((b) => (
                  <option key={b.id} value={String(b.id)}>{b.name}</option>
                ))}
              </AppSelect>
            )}
            {range === "custom" && (
              <>
                <Input
                  type="date"
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                  className={selectCls}
                  aria-label="من تاريخ"
                />
                <Input
                  type="date"
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                  className={selectCls}
                  aria-label="إلى تاريخ"
                />
              </>
            )}
            <AppSelect
              value={range}
              onValueChange={(v) => setRange(v as typeof range)}
              aria-label="الفترة"
              className="w-32"
            >
              {RANGES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </AppSelect>
            <Button
              variant="outline"
              size="sm"
              disabled={!validRange || !s}
              onClick={() => {
                if (!s) return;
                const ok = printReportDoc({
                  title: "تقرير جاهزية البطاقات الرقمية",
                  headerExtra: [
                    { label: "الفترة", value: `${period.from} — ${period.to}` },
                    { label: "الفرع", value: selectedBranch ? (branches.data?.find((b) => String(b.id) === String(selectedBranch))?.name ?? `فرع #${selectedBranch}`) : "كل الفروع" },
                  ],
                  meta: [
                    {
                      title: "ملخّص الفترة",
                      fields: [
                        { label: "صافي حركة الكروت", value: String(s?.cards ?? 0) },
                        { label: "صافي المبيعات", value: fmtAr(s?.sales ?? "0") },
                        ...(showCost ? [
                          { label: "تكلفة الكروت المباعة", value: fmtAr(s?.providerShare ?? "0") },
                          { label: "ربح المكتبة", value: fmtAr(s?.profit ?? "0") },
                        ] : []),
                        {
                          label: "أرصدة المحافظ",
                          value:
                            balances.data?.totalAsset == null
                              ? "مخفي"
                              : fmtAr(balances.data.totalAsset),
                        },
                        {
                          label: "مستحقات المزوّدين الآجلين",
                          value:
                            !showCost && dues.data?.totalDue == null
                              ? "مخفي"
                              : fmtAr(dues.data?.totalDue ?? "0"),
                        },
                      ],
                    },
                  ],
                  columns: [
                    { key: "offering", label: "البطاقة" },
                    { key: "provider", label: "المزوّد" },
                    { key: "cards", label: "العدد", align: "center", numeric: true },
                    { key: "sales", label: "المبيعات", align: "left", numeric: true },
                    ...(showCost ? [{ key: "profit", label: "الربح", align: "left" as const, numeric: true }] : []),
                  ],
                  rows: (top.data ?? []).map((t) => ({
                    offering: t.offeringName,
                    provider: t.providerName,
                    cards: String(t.cards),
                    sales: fmtAr(t.sales),
                    ...(showCost ? { profit: fmtAr(t.profit ?? "0") } : {}),
                  })),
                  emptyText: "لا مبيعات في هذه الفترة.",
                });
                if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
              }}
            >
              <Printer aria-hidden className="size-4" /> طباعة الملخّص A4
            </Button>
          </div>
        }
      />

      {!validRange && <p role="alert" className="text-sm text-destructive">أدخل تاريخ بداية ونهاية صالحين، على أن تكون النهاية بعد البداية أو مساوية لها.</p>}
      {/* بطاقات الملخّص */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="صافي حركة الكروت" value={String(s?.cards ?? 0)} sub={`${s?.grossCards ?? 0} مباعة · ${s?.refundedCards ?? 0} مردودة`} icon={CreditCard} />
        <StatCard label="صافي المبيعات" value={fmtAr(s?.sales ?? "0")} sub={`بيع ${fmtAr(s?.grossSales ?? "0")} · ردود ${fmtAr(s?.refunds ?? "0")}`} icon={TrendingUp} />
        {showCost && (
          <>
            <StatCard label="تكلفة الكروت المباعة" value={fmtAr(s!.providerShare!)} />
            <StatCard label="ربح المكتبة" value={fmtAr(s!.profit!)} tone="positive" />
          </>
        )}
        {!showCost && (
          <StatCard
            label="أرصدة لدى المزوّدين"
            value={
              balances.data?.totalAsset == null
                ? "مخفي"
                : fmtAr(balances.data.totalAsset)
            }
            icon={Wallet}
          />
        )}
      </div>
      {s?.countsComplete === false && <p role="status" className="border p-3 text-sm">
        تتضمن الفترة تسوية ردود تاريخية بقيمة {fmtAr(s.legacyAdjustment.sales)} د.ع. دخلت في الصافي بتاريخ الحركة؛ تعذّر توزيعها الموثوق على عدد الكروت وأنماط التمويل، فتظهر منفصلة عن جداول التفصيل.
      </p>}

      {/* تنبيهات تشغيلية قابلة للنقر الفعلي */}
      {((pending.data?.needsReview ?? 0) > 0 ||
        (health.data?.needsAttention.length ?? 0) > 0 ||
        ((validRange ? recon.data : undefined)?.open ?? 0) > 0) && (
        <Card>
          <CardHeader className="flex flex-row items-center gap-2 text-sm font-medium">
            <AlertTriangle aria-hidden className="size-4 text-[var(--sem-warn)]" /> يحتاج تدخّلاً
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2 pb-4 text-sm">
            {(pending.data?.needsReview ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => navigate("/digital-cards?tab=review")}
                className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 px-3 py-1.5 text-start font-medium transition-colors hover:bg-[var(--sem-warn-bg)]"
              >
                {pending.data?.needsReview} عملية كروت لم تكتمل — افتح «عمليات تحتاج معالجة»
              </button>
            )}
            {(health.data?.needsAttention.length ?? 0) > 0 && (
              <button
                type="button"
                onClick={() =>
                  readinessCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
                }
                className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 px-3 py-1.5 text-start font-medium transition-colors hover:bg-[var(--sem-warn-bg)]"
              >
                {health.data?.needsAttention.length} بطاقة غير جاهزة للبيع — انتقل لجدول الجاهزية
              </button>
            )}
            {((validRange ? recon.data : undefined)?.open ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => navigate("/digital-cards?tab=review")}
                className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 px-3 py-1.5 text-start font-medium transition-colors hover:bg-[var(--sem-warn-bg)]"
              >
                {(validRange ? recon.data : undefined)?.open} اختلاف في رصيد جهاز يحتاج معالجة ({fmtAr((validRange ? recon.data : undefined)?.openVarianceTotal ?? "0")})
              </button>
            )}
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* أرصدة المحافظ */}
        <Card>
          <CardHeader className="text-sm font-medium">
            أرصدة المحافظ — الإجمالي{" "}
            {balances.data?.totalAsset == null
              ? "مخفي"
              : fmtAr(balances.data.totalAsset)}
          </CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={balances.data?.wallets ?? []}
              loading={balances.isLoading}
              error={balances.error}
              onRetry={() => void balances.refetch()}
              emptyText="لا محافظ مفعّلة."
              columns={[
                { id: "wallet", header: "حساب رصيد الجهاز", cell: ({ row }) => row.original.walletName },
                { id: "provider", header: "المزوّد", cell: ({ row }) => <span className="text-muted-foreground">{row.original.providerName}</span> },
                {
                  id: "available",
                  header: "المتاح",
                  meta: { kind: "money" },
                  cell: ({ row }) =>
                    row.original.available == null ? (
                      <span className="text-muted-foreground">مخفي</span>
                    ) : (
                      <span className={row.original.isLow ? "text-destructive font-medium" : undefined}>{fmtAr(row.original.available)}</span>
                    ),
                },
              ]}
            />
          </CardContent>
        </Card>

        {/* ذمم المزوّدين الآجلين */}
        <Card>
          <CardHeader className="text-sm font-medium">
            مستحقّات المزوّدين الآجلين — الإجمالي {fmtAr(dues.data?.totalDue ?? "0")}
          </CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={dues.data?.providers ?? []}
              loading={dues.isLoading}
              error={dues.error}
              onRetry={() => void dues.refetch()}
              emptyText="لا مزوّدين آجلين."
              columns={[
                { id: "provider", header: "المزود", cell: ({ row }) => row.original.providerName },
                { id: "cycle", header: "دورة التسوية", cell: ({ row }) => <span className="text-xs text-muted-foreground">{({ DAILY: "يومي", WEEKLY: "اسبوعي", BIWEEKLY: "نصف شهري", MONTHLY: "شهري", ON_DEMAND: "عند الطلب" } as Record<string, string>)[row.original.settlementCycle] ?? row.original.settlementCycle}</span> },
                { id: "due", header: "المستحقّ", meta: { kind: "money" }, cell: ({ row }) => <span className="font-medium">{fmtAr(row.original.due)}</span> },
              ]}
            />
          </CardContent>
        </Card>
      </div>

      {/* الأكثر مبيعاً */}
      <Card>
        <CardHeader className="text-sm font-medium">الأكثر مبيعاً في الفترة</CardHeader>
        <CardContent className="p-0">
          <DataTable
            {...PANEL_TABLE}
            data={validRange ? top.data ?? [] : []}
            loading={top.isLoading}
            error={top.error}
            onRetry={() => void top.refetch()}
            emptyText="لا مبيعات في هذه الفترة."
            columns={[
              { id: "offering", header: "البطاقة", cell: ({ row }) => <span className="font-medium">{row.original.offeringName}</span> },
              { id: "provider", header: "المزوّد", cell: ({ row }) => <span className="text-muted-foreground">{row.original.providerName}</span> },
              { id: "cards", header: "العدد", meta: { kind: "number" }, cell: ({ row }) => row.original.cards },
              { id: "sales", header: "المبيعات", meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.sales) },
              // عمود الربح يتبع صلاحية رؤية الكلفة — مرآةُ الحارس نفسه في بقيّة اللوحة.
              ...(showCost
                ? [{ id: "profit", header: "الربح", meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.profit ?? "0") } as TopColumn]
                : []),
            ]}
          />
        </CardContent>
      </Card>

      {/* الحالات المعلّقة */}
      <Card>
        <CardHeader className="text-sm font-medium">
          عمليات بيع لم تكتمل ({pending.data?.total ?? 0})
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            {...PANEL_TABLE}
            data={pending.data?.items ?? []}
            loading={pending.isLoading}
            error={pending.error}
            onRetry={() => void pending.refetch()}
            emptyText="لا عمليات معلّقة — كل البيوع مُثبَّتة."
            getRowClassName={(p) => (p.status === "NEEDS_REVIEW" ? "bg-destructive/5" : undefined)}
            columns={[
              { id: "id", header: "رقم", meta: { kind: "number", width: "id" }, cell: ({ row }) => row.original.id },
              { id: "branch", header: "الفرع", cell: ({ row }) => <span className="text-muted-foreground">{row.original.branchName}</span> },
              { id: "status", header: "الحالة", cell: ({ row }) => digitalSaleIntentStatusLabel(row.original.status) },
              { id: "expected", header: "قيمة البيع", meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.expectedTotal) },
            ]}
          />
        </CardContent>
      </Card>

      {/* جاهزية البيع + تفصيل طريقة سداد المزوّد */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card ref={readinessCardRef}>
          <CardHeader className="text-sm font-medium">
            جاهزية البيع — {health.data?.ready ?? 0} من {health.data?.total ?? 0} جاهزة
          </CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={health.data?.needsAttention ?? []}
              loading={health.isLoading}
              error={health.error}
              onRetry={() => void health.refetch()}
              emptyText="كل البطاقات جاهزة للبيع في النطاق المحدد."
              columns={[
                { id: "offering", header: "البطاقة", cell: ({ row }) => row.original.offeringName },
                { id: "branch", header: "الفرع", cell: ({ row }) => <span className="text-muted-foreground">{row.original.branchName}</span> },
                { id: "reason", header: "ما الذي يمنع البيع؟", meta: { wrap: true }, cell: ({ row }) => AVAIL_LABEL[row.original.availability] ?? row.original.availability },
                {
                  id: "action",
                  header: "الإجراء",
                  meta: { kind: "actions" },
                  cell: ({ row }) => {
                    const h = row.original;
                    const pricingIssue = h.availability === "NO_PRICE" || h.availability === "STALE_PRICE";
                    const balanceIssue = h.availability === "INSUFFICIENT_BALANCE" || h.availability === "WALLET_INACTIVE";
                    return (
                      <RowActions
                        mode="inline"
                        actions={[{
                          key: "fix-readiness",
                          kind: "edit",
                          label: pricingIssue ? "فتح التسعير" : balanceIssue ? "فتح رصيد المزوّد" : "إصلاح الربط",
                          hidden: !digitalAccess.can(`digitalCards.${pricingIssue ? "pricing.getMorningSheet" : balanceIssue ? "wallets.list" : "offerings.list"}`),
                          gate: digitalAccess.canonical ? undefined : { module: "digital_cards", level: "READ" },
                          onSelect: () => {
                            const params = new URLSearchParams({ tab: pricingIssue ? "pricing" : balanceIssue ? "wallets" : "offerings" });
                            params.set("branchId", String(h.branchId));
                            params.set("providerId", String(h.providerId));
                            params.set("offeringId", String(h.offeringId));
                            if (balanceIssue && h.walletId != null) {
                              params.set("walletId", String(h.walletId));
                            }
                            params.set("filter", pricingIssue ? "missingToday" : balanceIssue ? "lowBalance" : "unlinked");
                            navigate(`/digital-cards?${params.toString()}`);
                          },
                        }]}
                      />
                    );
                  },
                },
              ]}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="text-sm font-medium">حسب طريقة سداد المزوّد</CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={s?.byMode ?? []}
              loading={summary.isLoading}
              error={summary.error}
              onRetry={() => void summary.refetch()}
              emptyText="لا مبيعات في هذه الفترة."
              columns={[
                { id: "mode", header: "طريقة السداد", cell: ({ row }) => MODE_LABEL[row.original.settlementMode] ?? row.original.settlementMode },
                { id: "cards", header: "كروت", meta: { kind: "number" }, cell: ({ row }) => row.original.cards },
                { id: "sales", header: "المبيعات", meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.sales) },
                ...(showCost
                  ? [{ id: "profit", header: "الربح", meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.profit ?? "0") } as ModeColumn]
                  : []),
              ]}
            />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
