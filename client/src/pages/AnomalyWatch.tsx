// رقيب الشذوذ — ٧ كواشف حتمية لمنع تسرّب الأموال (بلا أي ذكاء اصطناعي):
// بيع دون الكلفة (لقطة الكلفة التاريخية) · طفرة خصومات لكل كاشير · تركّز المرتجعات ·
// عجوزات الورديات · عكس السندات · سلامة تسلسل الترقيم (كاشف عبث بقاعدة البيانات) ·
// تركّز سحوبات بضاعة الأمانة (ضابط تعويضيّ لـSOD السحب أحاديّ الفاعل).
// الجداول تعرض الجميع والأعلام ترتّب لا تحجب. تصدير Excel متعدد الأوراق (ورقة لكل كاشف).
import { useEffect, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { AlertTriangle, ExternalLink, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DraftDetailsModal } from "@/pages/reception/ReceptionDraftsPage";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { PeriodFilter, presetRange, ymd, type PeriodValue } from "@/components/reports/PeriodFilter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LoadingState, ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtAr, formatQuantity } from "@/lib/money";
import { exportSheets, type SheetSpec } from "@/lib/export";
import { selectCls } from "@/lib/ui/formStyles";
import { printReportDoc } from "@/lib/printing/reportDoc";

type AW = RouterOutputs["reports"]["anomalyWatch"];

/* ————— بناة أعمدة الكواشف —————
 * الكواشف الستّة عشر متطابقةُ الشكل: صفٌّ يُلوَّن حين يُعلَّم، وأعمدةٌ رقمية تُبرَز عند
 * التعليم، وعمودُ علمٍ أخيرٌ بلا رأس. البناة أدناه تمنع تكرار ذلك ستّ عشرة مرّة —
 * وتمنع الانجراف الذي بدأت منه هذه الحملة (كل جدولٍ يقرّر تنسيقه بنفسه).
 */

type Flaggable = { flagged?: boolean };

/** عمود العلم — بلا رأس، في نهاية كل كاشف. */
function flagCol<T extends Flaggable>(): ColumnDef<T, unknown> {
  return {
    id: "flag",
    header: "",
    meta: { align: "end", width: "status" },
    cell: ({ row }) =>
      row.original.flagged ? (
        <span className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive">
          <AlertTriangle aria-hidden className="size-3" />
          مؤشر
        </span>
      ) : null,
  };
}

/**
 * تلوين الصفّ المُعلَّم. النبرة تتبع طبيعة الكاشف ولا تُوحَّد:
 * `danger` لخسارةٍ أو عبثٍ مؤكَّد، و`warn` لنمطٍ يستوجب متابعةً لا اتّهاماً.
 */
const flagRow =
  (tone: "danger" | "warn" = "danger") =>
  (r: Flaggable) =>
    r.flagged ? (tone === "danger" ? "bg-destructive/5" : "bg-[var(--sem-warn-bg)]") : undefined;

/** يُبرِز قيمةً رقمية حين يكون صفُّها معلَّماً. */
function strong(flagged: boolean | undefined, node: React.ReactNode) {
  return flagged ? <span className="font-bold text-destructive">{node}</span> : <>{node}</>;
}

/*
 * ⚠️ كلُّ بانٍ يضع `accessorFn` بجانب `cell` (Codex P2 على PR #939): «نسخ القيمة» في قائمة
 * سياق الجدول يقرأ `row.getValue(id)`، والعمودُ الذي يعرّف `id` و`cell` وحدَهما يُرجع
 * `undefined` ⇒ تُنسَخ الرؤوسُ بقيمٍ فارغة والأمرُ يختفي رغم وجود محتوى ظاهر.
 * تمريرُ نفس الجالب آمنٌ: `cellPrimitive` يُسقط عناصر React فيبقى النصُّ والرقم وحدهما.
 */

/** عمود نصّي بسيط. */
function txtCol<T>(id: string, header: string, get: (r: T) => React.ReactNode): ColumnDef<T, unknown> {
  return { id, header, accessorFn: get, cell: ({ row }) => get(row.original) };
}

/** عمود رقميّ (عدّ أو نسبة) — `kind: "number"` يتكفّل بالمحاذاة وعزل الاتّجاه. */
function numCol<T>(id: string, header: string, get: (r: T) => React.ReactNode): ColumnDef<T, unknown> {
  return { id, header, accessorFn: get, meta: { kind: "number" }, cell: ({ row }) => get(row.original) };
}

/** عمود مبلغ. */
function moneyCol<T>(id: string, header: string, get: (r: T) => React.ReactNode): ColumnDef<T, unknown> {
  return { id, header, accessorFn: get, meta: { kind: "money" }, cell: ({ row }) => get(row.original) };
}

/** الخصائص المشتركة لكل جداول الكواشف: مُضمَّنة في بطاقةٍ تحمل العنوان والعدّ. */
const DETECTOR_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: Infinity } as const;

const NOTE =
  "كواشف حتمية على بيانات النظام كما هي: «دون الكلفة» يقارن بلقطة الكلفة وقت البيع لا الكلفة الحالية؛ " +
  "«معالجو الإرجاع» من سجلّ التدقيق (قد ينقص عند تعذّر تسجيله)؛ أي فجوة تسلسل تعني حذف صفوف من قاعدة البيانات مباشرةً (مستحيلة من التطبيق).";


/** فترة افتراضية: آخر ٧ أيام (تقرير أسبوعي بطبيعته — تُحسب عند فتح التقرير لا تحميل الحزمة). */
const defaultWeekPeriod = (): PeriodValue => ({ ...presetRange("week"), preset: "week" });

function isValidIsoYmd(v: string | null): v is string {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && ymd(d) === v;
}

export function parseAnomalyWatchSearch(
  search: string,
  fallback: PeriodValue = defaultWeekPeriod(),
): { period: PeriodValue; branchId: number | "" } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawFrom = params.get("from");
  const rawTo = params.get("to");
  const period: PeriodValue =
    isValidIsoYmd(rawFrom) && isValidIsoYmd(rawTo) && rawFrom <= rawTo
      ? { from: rawFrom, to: rawTo, preset: "custom" }
      : fallback;
  const rawBranch = params.get("branch") ?? params.get("branchId");
  const parsedBranch = rawBranch ? Number(rawBranch) : NaN;
  const branchId: number | "" =
    Number.isInteger(parsedBranch) && parsedBranch > 0 ? parsedBranch : "";
  return { period, branchId };
}

function SectionCard({
  title,
  subtitle,
  count,
  failed,
  children,
}: {
  title: string;
  subtitle?: string;
  count?: number;
  failed?: boolean;
  children: React.ReactNode;
}) {
  if (!failed && typeof count === "number" && count === 0) {
    return (
      <Card>
        <details className="group">
          <summary
            className="flex cursor-pointer select-none items-center justify-between px-3.5 py-2 text-xs font-semibold text-muted-foreground hover:text-foreground"
            title={subtitle}
          >
            <span>{title}</span>
            <span className="rounded-full bg-[var(--sem-pos-bg)] px-2 py-0.5 text-2xs font-medium text-[var(--sem-pos)] tabular-nums">
              سليم (0)
            </span>
          </summary>
          <div className="border-t p-0 overflow-x-auto">
            {subtitle && <p className="px-3.5 py-1.5 text-xs text-muted-foreground border-b bg-muted/20">{subtitle}</p>}
            {children}
          </div>
        </details>
      </Card>
    );
  }
  return (
    <Card className={failed ? "border-destructive/40" : undefined}>
      <CardHeader className="py-2.5 px-3.5">
        <CardTitle className="flex items-center justify-between text-sm">
          <span>{title}</span>
          {failed ? (
            <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-semibold text-destructive">
              تعذر الفحص
            </span>
          ) : typeof count === "number" && count > 0 ? (
            <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-semibold text-destructive tabular-nums">
              {count}
            </span>
          ) : null}
        </CardTitle>
        {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
      </CardHeader>
      <CardContent className="p-0 overflow-x-auto">
        {failed && (
          <p className="border-b bg-destructive/5 px-3.5 py-2.5 text-xs font-medium text-destructive">
            تعذر تشغيل استعلام هذا الكاشف الرقابي — لا تعد النتيجة سليمة حتى معالجة الخطأ وإعادة التحديث.
          </p>
        )}
        {children}
      </CardContent>
    </Card>
  );
}

export default function AnomalyWatch() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const [period, setPeriod] = useState<PeriodValue>(() => parseAnomalyWatchSearch(search).period);
  const [branchId, setBranchId] = useState<number | "">(() => parseAnomalyWatchSearch(search).branchId);

  useEffect(() => {
    if (!search) return;
    const next = parseAnomalyWatchSearch(search);
    if (next.period.preset === "custom") setPeriod(next.period);
    if (next.branchId !== "") setBranchId(next.branchId);
  }, [search]);
  const [activeDraftActionId, setActiveDraftActionId] = useState<number | null>(null);
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const q = trpc.reports.anomalyWatch.useQuery({
    from: period.from,
    to: period.to,
    branchId: resolveScopedBranchFilter(me.data, branchId),
  });
  const aw: AW | undefined = q.data;
  const failedSet = new Set(aw?.failedSources ?? []);

  const kpis: KpiItem[] = aw
    ? [
        { label: "أسطر بيع دون الكلفة", value: String(aw.kpis.belowCostLines), tone: aw.kpis.belowCostLines > 0 ? "negative" : "positive" },
        { label: "خسارة البيع دون الكلفة", value: fmtAr(aw.kpis.belowCostLoss), tone: aw.kpis.belowCostLines > 0 ? "negative" : "default" },
        { label: "كاشيرية بخصم مُعلَّم", value: String(aw.kpis.flaggedDiscountCashiers), tone: aw.kpis.flaggedDiscountCashiers > 0 ? "warning" : "positive" },
        { label: "بائعون بمرتجع مُعلَّم", value: String(aw.kpis.flaggedReturnSellers), tone: aw.kpis.flaggedReturnSellers > 0 ? "warning" : "positive" },
        { label: "كاشيرية بعجوزات", value: String(aw.kpis.flaggedShortageCashiers), tone: aw.kpis.flaggedShortageCashiers > 0 ? "warning" : "positive" },
        { label: "سندات معكوسة", value: String(aw.kpis.reversedVouchers), tone: aw.kpis.reversedVouchers > 0 ? "info" : "positive" },
        { label: "أيام بفجوة تسلسل", value: String(aw.kpis.sequenceGapDays), tone: aw.kpis.sequenceGapDays > 0 ? "negative" : "positive" },
        { label: "مُنشئو سحب أمانة مُعلَّمون", value: String(aw.kpis.flaggedConsignWithdrawers), tone: aw.kpis.flaggedConsignWithdrawers > 0 ? "warning" : "positive" },
        { label: "مُلغو طلبات مموّلة مُعلَّمون", value: String(aw.kpis.flaggedCancelledFundedDrafters), tone: aw.kpis.flaggedCancelledFundedDrafters > 0 ? "warning" : "positive" },
        { label: "محصّلو رصيد زين مُعلَّمون", value: String(aw.kpis.flaggedTelecomCollectors), tone: aw.kpis.flaggedTelecomCollectors > 0 ? "warning" : "positive" },
      ]
    : [];

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");

  function onExport() {
    if (!aw) return;
    const meta = [
      { label: "الفترة", value: `${aw.from} — ${aw.to}` },
      { label: "الفرع", value: branchLabel },
    ];
    const sheets: SheetSpec[] = [
      {
        sheetName: "دون الكلفة — كاشيرية",
        title: "بيع دون الكلفة حسب الكاشير",
        meta,
        columns: [
          { key: "userName", header: "الكاشير" },
          { key: "lineCount", header: "الأسطر" },
          { key: "lossValue", header: "الخسارة", money: true, map: (r: any) => Number(r.lossValue) },
        ],
        rows: aw.belowCost.cashiers as any[],
      },
      {
        sheetName: "دون الكلفة — أسوأ الأسطر",
        title: "أسوأ أسطر البيع دون الكلفة",
        meta,
        columns: [
          { key: "invoiceNumber", header: "الفاتورة" },
          { key: "invoiceDate", header: "التاريخ" },
          { key: "userName", header: "الكاشير" },
          { key: "productName", header: "الصنف" },
          { key: "quantity", header: "الكمية" },
          { key: "lineTotal", header: "صافي السطر", money: true, map: (r: any) => Number(r.lineTotal) },
          { key: "lineCost", header: "كلفة السطر", money: true, map: (r: any) => Number(r.lineCost) },
          { key: "lossValue", header: "الخسارة", money: true, map: (r: any) => Number(r.lossValue) },
        ],
        rows: aw.belowCost.worstLines as any[],
      },
      {
        sheetName: "الخصومات",
        title: `الخصومات اليدوية حسب الكاشير (متوسط النطاق ${aw.discounts.scopeAvgRatePct}%)`,
        meta,
        columns: [
          { key: "userName", header: "الكاشير" },
          { key: "invoiceCount", header: "الفواتير" },
          { key: "grossTotal", header: "البيع قبل الخصم", money: true, map: (r: any) => Number(r.grossTotal) },
          { key: "manualDiscount", header: "الخصم اليدوي", money: true, map: (r: any) => Number(r.manualDiscount) },
          { key: "discountRatePct", header: "النسبة %" },
          { key: "promoDiscount", header: "خصم العروض", money: true, map: (r: any) => Number(r.promoDiscount) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.discounts.rows as any[],
      },
      {
        sheetName: "المرتجعات — البائعون",
        title: `المرتجعات على بائع الفاتورة (متوسط النطاق ${aw.returns.scopeAvgRatePct}%)`,
        meta,
        columns: [
          { key: "userName", header: "البائع" },
          { key: "invoiceCount", header: "الفواتير" },
          { key: "salesTotal", header: "المبيعات", money: true, map: (r: any) => Number(r.salesTotal) },
          { key: "returnedTotal", header: "المرتجع", money: true, map: (r: any) => Number(r.returnedTotal) },
          { key: "returnRatePct", header: "النسبة %" },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.returns.sellers as any[],
      },
      {
        sheetName: "معالجو الارجاع",
        title: "معالجو عمليات الارجاع (من سجل التدقيق)",
        meta,
        columns: [
          { key: "userName", header: "المستخدم" },
          { key: "opsCount", header: "عمليات ارجاع" },
        ],
        rows: aw.returns.processors as any[],
      },
      {
        sheetName: "العجوزات",
        title: "عجوزات/فوائض الورديات حسب الكاشير",
        meta,
        columns: [
          { key: "userName", header: "الكاشير" },
          { key: "closedShifts", header: "ورديات مغلقة" },
          { key: "shortageShifts", header: "ورديات عجز" },
          { key: "totalShortage", header: "إجمالي العجز", money: true, map: (r: any) => Number(r.totalShortage) },
          { key: "totalSurplus", header: "إجمالي الفائض", money: true, map: (r: any) => Number(r.totalSurplus) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.shiftShortages.rows as any[],
      },
      {
        sheetName: "السندات المعكوسة",
        title: "السندات المعكوسة في الفترة",
        meta,
        columns: [
          { key: "voucherNumber", header: "السند" },
          { key: "direction", header: "الاتجاه", map: (r: any) => (r.direction === "OUT" ? "صرف" : "قبض") },
          { key: "amount", header: "المبلغ", money: true, map: (r: any) => Number(r.amount) },
          { key: "createdByName", header: "منشئه" },
          { key: "reversedByName", header: "عاكسه" },
          { key: "reversedAt", header: "وقت العكس" },
        ],
        rows: aw.reversedVouchers.rows as any[],
      },
      {
        sheetName: "فجوات التسلسل",
        title: "فجوات تسلسل ترقيم الفواتير (كاشف عبث)",
        meta,
        columns: [
          { key: "branchName", header: "الفرع" },
          { key: "day", header: "اليوم" },
          { key: "actualCount", header: "الموجود" },
          { key: "maxSeq", header: "أعلى تسلسل" },
          { key: "missing", header: "المفقود" },
        ],
        rows: aw.sequenceGaps.rows as any[],
      },
      {
        sheetName: "سحوبات الأمانة",
        title: "تركّز سحوبات بضاعة الأمانة حسب المُنشئ",
        meta,
        columns: [
          { key: "userName", header: "المُنشئ" },
          { key: "noteCount", header: "سندات السحب/الاستبدال" },
          { key: "totalQty", header: "الوحدات المسحوبة" },
          { key: "totalValue", header: "قيمة الحصص", money: true, map: (r: any) => Number(r.totalValue) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.consignWithdrawals.rows as any[],
      },
      {
        sheetName: "طلبات ممولة ملغاة",
        title: "طلبات محفوظة ممولة الغيت بلا تثبيت",
        meta,
        columns: [
          { key: "userName", header: "المنشئ" },
          { key: "draftCount", header: "الطلبات الملغاة الممولة" },
          { key: "collectedTotal", header: "المقبوض عليها", money: true, map: (r: any) => Number(r.collectedTotal) },
          { key: "refundedTotal", header: "المردود منها", money: true, map: (r: any) => Number(r.refundedTotal) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.cancelledFundedDrafts.rows as any[],
      },
      {
        sheetName: "تركز رصيد زين",
        title: "تركز قبض رصيد زين حسب الموظف",
        meta,
        columns: [
          { key: "userName", header: "الموظف" },
          { key: "telecomIn", header: "رصيد زين", money: true, map: (r: any) => Number(r.telecomIn) },
          { key: "totalIn", header: "اجمالي وارده", money: true, map: (r: any) => Number(r.totalIn) },
          { key: "sharePct", header: "النسبة %" },
          { key: "receiptCount", header: "عدد القبضات" },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.telecomShares.rows as any[],
      },
      {
        sheetName: "طلبات ممولة معلقة",
        title: "طلبات محفوظة ممولة معلقة اكثر من يوم",
        meta,
        columns: [
          { key: "draftNumber", header: "الطلب" },
          { key: "userName", header: "المنشئ" },
          { key: "heldNet", header: "المحتجز", money: true, map: (r: any) => Number(r.heldNet) },
          { key: "ageHours", header: "عمره (ساعات)" },
        ],
        rows: aw.fundedStaleDrafts.rows as any[],
      },
      {
        sheetName: "تسديد فواتير الغير",
        title: "تركز التسديد على فواتير الغير",
        meta,
        columns: [
          { key: "userName", header: "القابض" },
          { key: "receiptCount", header: "تسديدات على فواتير الغير" },
          { key: "totalAmount", header: "مجموعها", money: true, map: (r: any) => Number(r.totalAmount) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.othersCollections.rows as any[],
      },
      {
        sheetName: "خفض اجمالي بعد العربون",
        title: "خفض اجمالي طلب بعد قبض عربونه",
        meta,
        columns: [
          { key: "userName", header: "الفاعل" },
          { key: "eventCount", header: "مرات الخفض بعد القبض" },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.fundedReductions.rows as any[],
      },
      {
        sheetName: "عهد توصيل متقادمة",
        title: "عهد توصيل متقادمة",
        meta,
        columns: [
          { key: "partyName", header: "الجهة" },
          { key: "balance", header: "العهدة", money: true, map: (r: any) => Number(r.balance) },
          { key: "openCount", header: "ارساليات مفتوحة" },
          { key: "oldestDays", header: "اقدم (يوم)", map: (r: any) => r.oldestDays ?? "—" },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.deliveryCustodyAging.rows as any[],
      },
      {
        sheetName: "توريدات توصيل بعجز",
        title: "توريدات توصيل بعجز متكرر",
        meta,
        columns: [
          { key: "partyName", header: "الجهة" },
          { key: "remitCount", header: "توريدات الفترة" },
          { key: "shortCount", header: "منها بعجز" },
          { key: "shortfallTotal", header: "مجموع العجز", money: true, map: (r: any) => Number(r.shortfallTotal) },
          { key: "flagged", header: "مؤشر", map: (r: any) => (r.flagged ? "نعم" : "") },
        ],
        rows: aw.deliveryShortRemits.rows as any[],
      },
    ];
    exportSheets(`رقيب-الشذوذ-${aw.from}-${aw.to}`, sheets);
  }

  function onPrint() {
    if (!aw) return;
    printReportDoc({
      title: "رقيب الشذوذ — ملخص الكواشف والمؤشرات",
      note: NOTE,
      headerExtra: [
        { label: "الفترة", value: `${aw.from} — ${aw.to}` },
        { label: "الفرع", value: branchLabel },
      ],
      columns: [
        { key: "detector", label: "الكاشف الرقابي" },
        { key: "flaggedCount", label: "الحالات المرصودة", align: "left" },
        { key: "detail", label: "التفاصيل والأثر المالي" },
      ],
      rows: [
        {
          detector: "فجوات تسلسل الترقيم",
          flaggedCount: failedSet.has("D6") ? "تعذر الفحص" : fmtAr(aw.kpis.sequenceGapDays),
          detail: failedSet.has("D6") ? "تعطل مصدر الكاشف" : aw.kpis.sequenceGapDays > 0 ? "تحذير حرج — أيام بفجوات ترقيم" : "سليم (0)",
        },
        {
          detector: "بيع دون الكلفة",
          flaggedCount: fmtAr(aw.kpis.belowCostLines),
          detail: `إجمالي الخسارة: ${fmtAr(aw.kpis.belowCostLoss)} د.ع`,
        },
        {
          detector: "الخصومات اليدوية حسب الكاشير",
          flaggedCount: fmtAr(aw.kpis.flaggedDiscountCashiers),
          detail: `متوسط النطاق: ${fmtAr(aw.discounts.scopeAvgRatePct)}%`,
        },
        {
          detector: "تركّز المرتجعات",
          flaggedCount: fmtAr(aw.kpis.flaggedReturnSellers),
          detail: `متوسط النطاق: ${fmtAr(aw.returns.scopeAvgRatePct)}%`,
        },
        {
          detector: "عجوزات الورديات",
          flaggedCount: fmtAr(aw.kpis.flaggedShortageCashiers),
          detail: `عدد صفوف الكاشيرية: ${fmtAr(aw.shiftShortages.rows.length)}`,
        },
        {
          detector: "السندات المعكوسة",
          flaggedCount: fmtAr(aw.kpis.reversedVouchers),
          detail: "سندات قبض/صرف عُكست في الفترة",
        },
        {
          detector: "تركّز سحوبات بضاعة الأمانة",
          flaggedCount: fmtAr(aw.kpis.flaggedConsignWithdrawers),
          detail: "سندات سحب/استبدال أمانة",
        },
        {
          detector: "طلبات محفوظة مموّلة أُلغيت بلا تثبيت",
          flaggedCount: fmtAr(aw.kpis.flaggedCancelledFundedDrafters),
          detail: "نمط قبض عربون ثم ردّ وإلغاء",
        },
        {
          detector: "تركّز قبض رصيد زين",
          flaggedCount: fmtAr(aw.kpis.flaggedTelecomCollectors),
          detail: "نسبة تحصيل رصيد الاتصال",
        },
        {
          detector: "طلبات محفوظة مموّلة معلّقة > 24 ساعة",
          flaggedCount: fmtAr(aw.kpis.fundedStaleDrafts),
          detail: "لقطة حاضرة لعربون محتجز",
        },
        {
          detector: "تركّز التسديد على فواتير الغير",
          flaggedCount: fmtAr(aw.kpis.flaggedOthersCollectors),
          detail: "قبض متكرّر على فواتير أنشأها موظف آخر",
        },
        {
          detector: "خفض إجمالي طلبٍ بعد قبض عربونه",
          flaggedCount: fmtAr(aw.kpis.flaggedFundedReducers),
          detail: "مرّات خفض إجمالي الطلب بعد قبض العربون",
        },
        {
          detector: "عُهد توصيل متقادمة",
          flaggedCount: fmtAr(aw.kpis.flaggedDeliveryCustody),
          detail: "لقطة راهنة لعُهد مناديب/شركات توصيل متأخرة",
        },
        {
          detector: "توريدات توصيل بعجز متكرّر",
          flaggedCount: fmtAr(aw.kpis.flaggedDeliveryShortRemits),
          detail: "جهات توصيل بتوريدات ناقصة متكرّرة",
        },
      ],
      summary: kpis.slice(0, 6).map((k, idx, arr) => ({
        label: k.label,
        value: String(k.value),
        currency: /خسارة/.test(k.label),
        large: idx === arr.length - 1,
        bold: idx === arr.length - 1,
      })),
    });
  }

  return (
    <div className="[&_.workspace-status-bar]:static [&_.workspace-status-bar]:grid [&_.workspace-status-bar]:grid-cols-2 sm:[&_.workspace-status-bar]:grid-cols-5 [&_.workspace-status-bar]:gap-0 [&_.workspace-status-bar]:rounded-xl [&_.workspace-status-bar]:border [&_.workspace-status-bar]:border-border/80 [&_.workspace-status-bar]:p-0 [&_.workspace-status-bar]:overflow-hidden [&_.workspace-status-bar>div]:min-w-0 [&_.workspace-status-bar>div]:border-b [&_.workspace-status-bar>div]:border-e [&_.workspace-status-bar>div]:border-border/60 [&_.workspace-status-bar>div]:px-2.5 [&_.workspace-status-bar>div]:py-1.5">
    <ReportShell
      title="رقيب الشذوذ"
      description="كواشف رقابية حتمية لرصد البيع دون الكلفة والخصومات والمرتجعات والعجوزات وفجوات الترقيم."
      note={NOTE}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!aw}
      printDisabled={!aw || q.isLoading || q.isError}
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
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
              allOptionLabel="الكل"
            />
          </div>
        </div>
      }
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState message={q.error?.message} onRetry={() => q.refetch()} />
      ) : !aw ? (
        <p className="p-8 text-center text-sm text-muted-foreground">لا بيانات.</p>
      ) : (
        <div className="space-y-4">
          {aw.sourceErrors.length > 0 && (
            <div role="alert" className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive">
              <div className="flex items-start gap-2">
                <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
                <div className="space-y-1">
                  <p className="font-bold">تعذر تشغيل بعض الكواشف الرقابية — لا تعد الأقسام المتعطلة سليمة</p>
                  <p>المصادر المتأثرة: {aw.sourceErrors.join(" · ")}</p>
                </div>
              </div>
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void q.refetch()}>
                إعادة المحاولة
              </Button>
            </div>
          )}

          {/* D6 — الأخطر أولاً حين يقع */}
          {(aw.sequenceGaps.rows.length > 0 || failedSet.has("D6")) && (
            <SectionCard
              title="فجوات تسلسل الترقيم — تحذير حرج"
              subtitle="الترقيم لا يثقب من التطبيق إطلاقاً؛ الفجوة تعني حذف صفوف من قاعدة البيانات مباشرةً."
              count={aw.sequenceGaps.rows.length}
              failed={failedSet.has("D6")}
            >
              <DataTable<AW["sequenceGaps"]["rows"][number]>
                {...DETECTOR_TABLE}
                data={aw.sequenceGaps.rows}
                /* كل صفٍّ هنا حرجٌ بذاته — لا علمَ يميّز، فالوجودُ هو الإشارة. */
                getRowClassName={() => "bg-destructive/5"}
                columns={[
                  txtCol("branch", "الفرع", (r) => r.branchName || "كل الفروع (تسلسل عامّ موحد)"),
                  numCol("day", "اليوم", (r) => r.day || "—"),
                  numCol("actual", "الموجود", (r) => r.actualCount),
                  numCol("maxSeq", "أعلى تسلسل", (r) => r.maxSeq),
                  numCol("missing", "المفقود", (r) => (
                    <span className="font-bold text-destructive">
                      {Number.isFinite(r.missing) ? r.missing : 0}
                    </span>
                  )),
                ]}
              />
            </SectionCard>
          )}

          {/* D1 — بيع دون الكلفة */}
          <SectionCard
            title="بيع دون الكلفة"
            subtitle="أسطر بيع صافيها أقل من كلفتها وقت البيع (لقطة الكلفة التاريخية). الهدايا مجهولة الكلفة مستثناة."
            count={aw.kpis.belowCostLines}
            failed={failedSet.has("D1A") || failedSet.has("D1B")}
          >
            {aw.belowCost.cashiers.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">لا بيع دون الكلفة في الفترة.</p>
            ) : (
              <>
                <DataTable<AW["belowCost"]["cashiers"][number]>
                  {...DETECTOR_TABLE}
                  data={aw.belowCost.cashiers}
                  getRowClassName={() => "bg-destructive/5"}
                  columns={[
                    txtCol("user", "الكاشير", (r) => r.userName),
                    numCol("lines", "الأسطر", (r) => r.lineCount),
                    moneyCol("loss", "الخسارة", (r) => <span className="text-money-negative font-medium">{fmtAr(r.lossValue)}</span>),
                  ]}
                />
                <p className="border-t px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">أسوأ الأسطر (أعلى ١٠ خسارةً)</p>
                <DataTable<AW["belowCost"]["worstLines"][number]>
                  {...DETECTOR_TABLE}
                  data={aw.belowCost.worstLines}
                  columns={[
                    { id: "invoice", header: "الفاتورة", meta: { kind: "code" }, cell: ({ row }) => row.original.invoiceNumber },
                    numCol("date", "التاريخ", (r) => r.invoiceDate),
                    txtCol("user", "الكاشير", (r) => r.userName),
                    txtCol("product", "المنتج", (r) => r.productName),
                    numCol("qty", "الكمية", (r) => formatQuantity(r.quantity)),
                    moneyCol("net", "صافي السطر", (r) => fmtAr(r.lineTotal)),
                    moneyCol("cost", "كلفته", (r) => fmtAr(r.lineCost)),
                    moneyCol("loss", "الخسارة", (r) => <span className="text-money-negative font-medium">{fmtAr(r.lossValue)}</span>),
                  ]}
                />
              </>
            )}
          </SectionCard>

          {/* D2 — الخصومات */}
          <SectionCard
            title="الخصومات اليدوية حسب الكاشير"
            subtitle={`المؤشر: نسبة ≥ ضعفَي متوسط النطاق (${aw.discounts.scopeAvgRatePct}%) و≥ ٥٪. خصم العروض آليّ ويُعرض للسياق فقط.`}
            count={aw.kpis.flaggedDiscountCashiers}
            failed={failedSet.has("D2")}
          >
            <DataTable<AW["discounts"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.discounts.rows}
              getRowClassName={flagRow()}
              emptyText="لا مبيعات في الفترة."
              columns={[
                txtCol("user", "الكاشير", (r) => r.userName),
                numCol("invoices", "الفواتير", (r) => r.invoiceCount),
                moneyCol("gross", "البيع قبل الخصم", (r) => fmtAr(r.grossTotal)),
                moneyCol("manual", "الخصم اليدوي", (r) => fmtAr(r.manualDiscount)),
                numCol("rate", "النسبة", (r) => strong(r.flagged, `${r.discountRatePct}%`)),
                moneyCol("promo", "خصم العروض", (r) => <span className="text-muted-foreground">{fmtAr(r.promoDiscount)}</span>),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D3 — المرتجعات */}
          <SectionCard
            title="تركّز المرتجعات"
            subtitle={`نسبة مرتجعات مبيعات كل بائع (متوسط النطاق ${aw.returns.scopeAvgRatePct}%). «معالجو الإرجاع» من سجلّ التدقيق — قد ينقص.`}
            count={aw.kpis.flaggedReturnSellers}
            failed={failedSet.has("D3A") || failedSet.has("D3B")}
          >
            <DataTable<AW["returns"]["sellers"][number]>
              {...DETECTOR_TABLE}
              data={aw.returns.sellers}
              getRowClassName={flagRow()}
              emptyText="لا مبيعات في الفترة."
              columns={[
                txtCol("user", "البائع", (r) => r.userName),
                numCol("invoices", "الفواتير", (r) => r.invoiceCount),
                moneyCol("sales", "المبيعات", (r) => fmtAr(r.salesTotal)),
                moneyCol("returned", "المرتجع", (r) => fmtAr(r.returnedTotal)),
                numCol("rate", "النسبة", (r) => strong(r.flagged, `${r.returnRatePct}%`)),
                flagCol(),
              ]}
            />
            {aw.returns.processors.length > 0 && (
              <>
                <p className="border-t px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">معالجو الإرجاع (من سجلّ التدقيق)</p>
                <DataTable<AW["returns"]["processors"][number]>
                  {...DETECTOR_TABLE}
                  data={aw.returns.processors}
                  columns={[
                    txtCol("user", "المستخدم", (r) => r.userName),
                    numCol("ops", "عمليات إرجاع", (r) => r.opsCount),
                  ]}
                />
              </>
            )}
          </SectionCard>

          {/* D4 — العجوزات */}
          <SectionCard
            title="عجوزات الورديات"
            subtitle="المؤشر: ورديتا عجزٍ فأكثر بالفترة أو إجمالي عجز ≥ ٢٥٬٠٠٠ د.ع. الفائض يُعرض أيضاً (قد يدل على بيع غير مسجَّل)."
            count={aw.kpis.flaggedShortageCashiers}
            failed={failedSet.has("D4")}
          >
            <DataTable<AW["shiftShortages"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.shiftShortages.rows}
              getRowClassName={flagRow()}
              emptyText="لا فروقات صندوق في الفترة."
              columns={[
                txtCol("user", "الكاشير", (r) => r.userName),
                numCol("closed", "ورديات مغلقة", (r) => r.closedShifts),
                numCol("short", "ورديات عجز", (r) => strong(r.flagged, r.shortageShifts)),
                moneyCol("shortTotal", "إجمالي العجز", (r) => <span className="text-money-negative">{fmtAr(r.totalShortage)}</span>),
                moneyCol("surplus", "إجمالي الفائض", (r) => <span className="text-muted-foreground">{fmtAr(r.totalSurplus)}</span>),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D5 — السندات المعكوسة */}
          <SectionCard
            title="السندات المعكوسة"
            subtitle="سندات قبض/صرف عُكست بالفترة. المؤشر: عاكسٌ عكس سندَين فأكثر."
            count={aw.kpis.reversedVouchers}
            failed={failedSet.has("D5")}
          >
            <DataTable<AW["reversedVouchers"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.reversedVouchers.rows}
              getRowClassName={flagRow()}
              emptyText="لا سندات معكوسة في الفترة."
              columns={[
                { id: "voucher", header: "السند", meta: { kind: "code" }, cell: ({ row }) => row.original.voucherNumber },
                txtCol("direction", "الاتجاه", (r) => (r.direction === "OUT" ? "صرف" : "قبض")),
                moneyCol("amount", "المبلغ", (r) => fmtAr(r.amount)),
                txtCol("createdBy", "منشئه", (r) => r.createdByName),
                txtCol("reversedBy", "عاكسه", (r) => r.reversedByName),
                numCol("reversedAt", "وقت العكس", (r) => r.reversedAt),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D7 — تركّز سحوبات بضاعة الأمانة (ضابط تعويضيّ لـSOD السحب أحاديّ الفاعل) */}
          <SectionCard
            title="تركّز سحوبات بضاعة الأمانة"
            subtitle="سندات سحب/استبدال بضاعة أمانة تُعيدها لمودِعها بلا فاعلٍ ثانٍ. المؤشر: مُنشئٌ أنشأ ٣ سندات فأكثر بالفترة."
            count={aw.kpis.flaggedConsignWithdrawers}
            failed={failedSet.has("D7")}
          >
            <DataTable<AW["consignWithdrawals"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.consignWithdrawals.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا سحوبات بضاعة أمانة في الفترة."
              columns={[
                txtCol("user", "المُنشئ", (r) => r.userName),
                numCol("notes", "سندات السحب/الاستبدال", (r) => strong(r.flagged, r.noteCount)),
                numCol("qty", "الوحدات المسحوبة", (r) => formatQuantity(r.totalQty)),
                moneyCol("value", "قيمة الحصص", (r) => <span className="text-muted-foreground">{fmtAr(r.totalValue)}</span>),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D8 (ش٤) — مسوّدات استقبالٍ مموّلة أُلغيت بلا تثبيت (نمط «اقبض ثم رُدّ ثم ألغِ») */}
          <SectionCard
            title="طلبات محفوظة مموّلة أُلغيت بلا تثبيت"
            subtitle="طلبٌ قُبض عليه عربون ثم رُدَّ وأُلغي بلا فاتورة — كل مستندٍ سليمٌ فردياً، والتكرار هو الإشارة. المؤشر: مُنشئٌ له طلبان فأكثر بالفترة."
            count={aw.kpis.flaggedCancelledFundedDrafters}
            failed={failedSet.has("D8")}
          >
            <DataTable<AW["cancelledFundedDrafts"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.cancelledFundedDrafts.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا طلبات مموّلة أُلغيت في الفترة."
              columns={[
                txtCol("user", "المُنشئ", (r) => r.userName),
                numCol("drafts", "الطلبات الملغاة المموّلة", (r) => strong(r.flagged, r.draftCount)),
                moneyCol("collected", "المقبوض عليها", (r) => fmtAr(r.collectedTotal)),
                moneyCol("refunded", "المردود منها", (r) => <span className="text-muted-foreground">{fmtAr(r.refundedTotal)}</span>),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D9 (ش٥ — §٩.٤) — نسبة رصيد زين من تحصيل الموظف: الطريقة الوحيدة بلا مُثبِتٍ خارجيّ */}
          <SectionCard
            title="تركّز قبض رصيد زين"
            subtitle="رصيد الاتصال بلا قسيمة جهازٍ ولا سجلّ مصرف — تركّزه لدى موظفٍ إشارةُ «نقدٌ قُبض وسُجِّل رصيداً». المؤشر: ≥٣٠٪ من وارده وبمبلغ ≥١٠٠ ألف بالفترة."
            count={aw.kpis.flaggedTelecomCollectors}
            failed={failedSet.has("D9")}
          >
            <DataTable<AW["telecomShares"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.telecomShares.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا قبض رصيد زين في الفترة."
              columns={[
                txtCol("user", "الموظف", (r) => r.userName),
                moneyCol("telecom", "رصيد زين", (r) => strong(r.flagged, fmtAr(r.telecomIn))),
                moneyCol("total", "إجمالي وارده", (r) => fmtAr(r.totalIn)),
                numCol("share", "النسبة", (r) => strong(r.flagged, `${r.sharePct}%`)),
                numCol("receipts", "عدد القبضات", (r) => r.receiptCount),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D10 (ش٦) — مسوّدات مموّلة معلّقة > ٢٤ ساعة: مال زبونٍ محتجزٌ بلا مستند نهائيّ */}
          <SectionCard
            title="طلبات محفوظة مموّلة معلّقة أكثر من يوم"
            subtitle="مالُ زبونٍ مقبوضٌ عربوناً وطلبُه ما زال معلّقاً بلا فاتورةٍ ولا إلغاء — كل صفٍّ إنذارٌ يُتابَع (تثبيتٌ أو ردّ). لقطة حاضرة لا تتقيّد بالفترة."
            count={aw.kpis.fundedStaleDrafts}
            failed={failedSet.has("D10")}
          >
            <div className="border-b bg-muted/20 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                يمكنك متابعة ومعالجة كافة المسودات والطلبات المحفوظة من التبويب المخصص في مركز الاستقبال
              </span>
              <Link
                href="/reception/operations?tab=drafts"
                className="inline-flex items-center gap-1 font-bold text-primary hover:underline"
              >
                <span>فتح تبويب الطلبات المحفوظة</span>
                <ExternalLink className="size-3" />
              </Link>
            </div>
            <DataTable<AW["fundedStaleDrafts"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.fundedStaleDrafts.rows}
              /* كل صفٍّ إنذارٌ بذاته — لا علمَ يميّز. */
              getRowClassName={() => "bg-[var(--sem-warn-bg)]"}
              emptyText="لا طلبات مموّلة معلّقة فوق يوم."
              columns={[
                {
                  id: "draft",
                  header: "الطلب",
                  meta: { kind: "code" },
                  cell: ({ row }) => (
                    <Link
                      href={`/reception/operations?tab=drafts&draftId=${row.original.draftId}`}
                      className="font-bold font-mono text-primary hover:underline inline-flex items-center gap-1"
                      title="معاينة في تبويب الطلبات المحفوظة"
                    >
                      <span>{row.original.draftNumber}</span>
                      <ExternalLink className="size-2.5 opacity-60" />
                    </Link>
                  ),
                },
                txtCol("user", "المُنشئ", (r) => r.userName),
                moneyCol("held", "المحتجز", (r) => <span className="font-bold text-destructive">{fmtAr(r.heldNet)}</span>),
                numCol("age", "عمره (ساعات)", (r) => r.ageHours),
                {
                  id: "actions",
                  header: "المعالجة",
                  meta: { align: "end" },
                  cell: ({ row }) => (
                    <div className="flex items-center gap-1.5 justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className="h-7 px-2 text-2xs gap-1"
                        onClick={() => setActiveDraftActionId(row.original.draftId)}
                        title="معاينة وحسم الطلب (رد العربون أو الإلغاء)"
                      >
                        <Eye className="size-3" />
                        معالجة وحسم
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-2xs gap-1"
                        onClick={() => {
                          navigate(`/reception?draftId=${row.original.draftId}`);
                        }}
                        title="إكمال الطلب وتثبيته في الكاشير"
                      >
                        <ExternalLink className="size-3" />
                        الكاشير
                      </Button>
                    </div>
                  ),
                },
              ]}
            />
          </SectionCard>

          {/* D11 (ش٦) — تركّز التسديدات على فواتير الغير لكل موظف */}
          <SectionCard
            title="تركّز التسديد على فواتير الغير"
            subtitle="القبض على فاتورة أنشأها زميلٌ مشروعٌ بنطاق الفرع — تكرارُه المكثّف لدى موظفٍ إشارةُ التفافٍ على مساءلة الدرج. المؤشر: ≥٥ تسديداتٍ بالفترة."
            count={aw.kpis.flaggedOthersCollectors}
            failed={failedSet.has("D11")}
          >
            <DataTable<AW["othersCollections"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.othersCollections.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا تسديدات على فواتير الغير في الفترة."
              columns={[
                txtCol("user", "القابض", (r) => r.userName),
                numCol("receipts", "تسديداتٌ على فواتير الغير", (r) => strong(r.flagged, r.receiptCount)),
                moneyCol("total", "مجموعها", (r) => fmtAr(r.totalAmount)),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D12 (ش٦) — خفض إجمالي طلبٍ مموّل بعد القبض (من حدث تدقيق syncDraft) */}
          <SectionCard
            title="خفض إجمالي طلبٍ بعد قبض عربونه"
            subtitle="خفضُ الطلب فوق المحتجز مشروعٌ — تكرارُه لدى موظفٍ إشارةُ تلاعبٍ بالأسعار بعد القبض. المؤشر: ≥٣ أحداثٍ بالفترة (من سجلّ التدقيق المتاح)."
            count={aw.kpis.flaggedFundedReducers}
            failed={failedSet.has("D12")}
          >
            <DataTable<AW["fundedReductions"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.fundedReductions.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا خفض إجمالياتٍ بعد قبضٍ في الفترة."
              columns={[
                txtCol("user", "الفاعل", (r) => r.userName),
                numCol("events", "مرّات الخفض بعد القبض", (r) => strong(r.flagged, r.eventCount)),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D13 (توصيل ١٠/٨) — عهدة مناديب متقادمة (لقطة راهنة لا تتقيد بالفترة) */}
          <SectionCard
            title="عُهد توصيل متقادمة"
            subtitle="نقدٌ بيد مندوب/شركة لم يُورَّد: العلم عند عمر ≥١٤ يوماً لأقدم إرسالية مفتوحة، أو عهدة ≥٢٠٠ ألف. لقطة حالةٍ راهنة — لا تتقيد بفترة التقرير."
            count={aw.kpis.flaggedDeliveryCustody}
            failed={failedSet.has("D13")}
          >
            <DataTable<AW["deliveryCustodyAging"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.deliveryCustodyAging.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا عُهد توصيل قائمة الآن."
              columns={[
                txtCol("party", "الجهة", (r) => r.partyName),
                moneyCol("balance", "العهدة", (r) => strong(r.flagged, fmtAr(r.balance))),
                numCol("open", "إرساليات مفتوحة", (r) => r.openCount),
                numCol("oldest", "أقدم (يوم)", (r) => strong(r.flagged, r.oldestDays ?? "—")),
                flagCol(),
              ]}
            />
          </SectionCard>

          {/* D14 (توصيل ١٠/٨) — توريدات بعجز متكرّرة لنفس الجهة */}
          <SectionCard
            title="توريدات توصيل بعجز متكرّر"
            subtitle="توريدُ أقلَّ من المتوقّع مرةً قد يكون ظرفاً؛ تكرارُه لنفس الجهة (≥٣ بالفترة) نمطُ «سلّم أقل» يستوجب المتابعة."
            count={aw.kpis.flaggedDeliveryShortRemits}
            failed={failedSet.has("D14")}
          >
            <DataTable<AW["deliveryShortRemits"]["rows"][number]>
              {...DETECTOR_TABLE}
              data={aw.deliveryShortRemits.rows}
              getRowClassName={flagRow("warn")}
              emptyText="لا توريدات بعجز في الفترة."
              columns={[
                txtCol("party", "الجهة", (r) => r.partyName),
                numCol("remits", "توريدات الفترة", (r) => r.remitCount),
                numCol("short", "منها بعجز", (r) => strong(r.flagged, r.shortCount)),
                moneyCol("shortfall", "مجموع العجز", (r) => <span className="text-money-negative">{fmtAr(r.shortfallTotal)}</span>),
                flagCol(),
              ]}
            />
          </SectionCard>
        </div>
      )}
      {activeDraftActionId != null && (
        <DraftDetailsModal
          draftId={activeDraftActionId}
          onClose={() => setActiveDraftActionId(null)}
          onActionSuccess={() => {
            void q.refetch();
          }}
          isElevated={true}
        />
      )}
    </ReportShell>
    </div>
  );
}
