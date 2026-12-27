// الميزانية العمومية المبسّطة (لقطة) — أصول / خصوم / حقوق ملكية (مشتقّة).
// عرض + Excel + طباعة A4. ⚠️ مبسّطة: المقبوضات مصنفة حسب وسيلة الدفع، الأصول بالتكلفة، حقوق الملكية مشتقّة.
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { FileCheck2 } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { LoadingState, ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtAr, D } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { toExcelMoney } from "@/lib/payrollAccrual";
import { ymd } from "@/components/reports/PeriodFilter";
import { inventoryValuationDescription } from "@/lib/reportFinancialPresentation";
import { selectCls } from "@/lib/ui/formStyles";

/** الحد الأعلى يطابق يوم المحاسبة UTC المستعمل في القيود والتقارير. */
function todayYmd(): string {
  return ymd(new Date());
}

type Pos = RouterOutputs["reports"]["financialPosition"];

const NOTE =
  "ميزانية مبسطة بالتكلفة: المقبوضات مصنفة حسب وسيلة الدفع، وحقوق الملكية = الأصول − الخصوم (الذمم على مستوى الشركة والمخزون والنقد حسب الفرع).";

export default function BalanceSheet() {
  const [branchId, setBranchId] = useState<number | "">("");
  // «كما في تاريخ» — فارغ يعني اللقطة الحيّة الآن (بلا تغيير سلوكيّ افتراضاً).
  const [asOf, setAsOf] = useState("");
  const branches = trpc.branches.list.useQuery();
  const q = trpc.reports.financialPosition.useQuery({
    branchId: branchId ? Number(branchId) : undefined,
    asOf: asOf || undefined,
  });
  const p = q.data;
  // المصدر والمبلغ يأتيان من استجابة واحدة؛ لا شارة لقطة فوق مبلغ حيّ من استعلام آخر.
  const inventoryValuation = p?.inventoryValuation;
  const inventorySourceLabel = inventoryValuation
    ? inventoryValuationDescription(inventoryValuation)
    : "";

  const sections = useMemo(() => {
    if (!p) return null;
    const assets = [
      { label: "النقد المقبوض فعلياً", v: p.cash },
      { label: "مقبوضات البطاقات", v: p.card },
      { label: "الصكوك المقبوضة", v: p.check },
      { label: "التحويلات المصرفية", v: p.transfer },
      { label: "المحافظ الإلكترونية", v: p.wallet },
      // مراجعة PR #495: بنودٌ يحتسبها إجمالي الأصول ولم تكن معروضةً في الجدول (فلا يجمع لمجموعه) —
      // رصيد زين وعهدة المناديب ورصيدنا لدى الصرّافين. «لا دينار بلا مسار وتبويب».
      { label: "رصيد زين (اتصالات)", v: p.telecom },
      { label: "رصيدنا لدى مزوّدي البطاقات", v: p.digitalWalletAsset },
      { label: "عهدة مناديب التوصيل (غير المدعومة بذمّة)", v: p.deliveryFloat },
      { label: "رصيدنا لدى الصرّافين", v: p.exchangeDebit },
      { label: "نقد أجنبي بالصندوق (مقوّم بالدينار)", v: p.foreignCashUsdAsset },
      { label: "نقد قيد التحويل بين الفروع", v: p.cashInTransit },
      { label: "الذمم المدينة (عملاء)", v: p.arDebit },
      { label: "سُلف للموردين", v: p.apDebit },
      { label: "تسوية مشتريات نقدية لنا", v: p.cashPurchaseClearingDebit },
      { label: "المخزون (بالتكلفة)", v: p.inventory },
      { label: "إنتاج وأوامر شغل قيد التنفيذ", v: p.workInProgress },
      { label: "الأصول الثابتة (بالتكلفة)", v: p.fixedAssets },
      { label: "سلف مستحقة على الموظفين", v: p.employeeAdvanceReceivable },
      { label: "رصيد صدقات مسترد مرحّل للمقاصة", v: p.sadaqahPrepaidAsset },
      { label: "مستحق لنا على الفروع الأخرى", v: p.dueFromBranches },
    ].filter((r) => !D(r.v).isZero());
    const liabilities = [
      { label: "الذمم الدائنة (موردون)", v: p.apCredit },
      { label: "تسوية مشتريات نقدية معلّقة", v: p.cashPurchaseClearingCredit },
      { label: "بضاعة مستلمة لم تُفوتر بعد", v: p.grniLiability },
      { label: "مصاريف وأصول مستحقة غير مسددة", v: p.accruedExpensesLiability },
      { label: "ضرائب مبيعات مستحقة", v: p.taxPayable },
      { label: "أمانات فوائض نقد غير مسوّاة", v: p.shiftVarianceSurplusLiability },
      { label: "سُلف العملاء", v: p.arCredit },
      // FIN-05: عرابين طلبات خدمة العملاء غير المُسلَّمة — التزامٌ يقابل النقد الداخل (الخدمة لم تُنجَز بعد).
      // مراجعة PR #495: يشمل عرابين الطلبات المحفوظة المفتوحة (تُفصَّل في السطر التالي).
      { label: "سُلف عملاء (عرابين طلبات خدمة)", v: p.customerAdvances },
      { label: "ما نَدين به للصرّافين", v: p.exchangeCredit },
      // ١٠/٨ — أجرة توصيل قُبضت في الدرج أمانةً للمندوب ولم تُصرف له بعد (نقدها ضمن «النقد»).
      { label: "أمانات أجور توصيل معلّقة", v: p.deliveryFeeHeldLiability },
      { label: "أجور توصيل مكتسبة غير مدفوعة", v: p.deliveryFeeDueLiability },
      {
        label: "التزامات مبالغ بالنيابة عن الغير",
        v: p.fulfillmentPassThroughLiability,
      },
      {
        label: "إيراد خدمات مؤجل حتى الإكمال",
        v: p.fulfillmentDeferredRevenue,
      },
      {
        label: "مستحقات متعهدين خارج ذمم الموردين",
        v: p.fulfillmentPayeeLiability,
      },
      { label: "فائض قبض مستحق للعملاء", v: p.fulfillmentCustomerCredit },
      { label: "صافي رواتب مستحق للموظفين", v: p.accruedSalaryLiability },
      { label: "ضريبة رواتب مستحقة التحويل", v: p.payrollTaxPayable },
      { label: "ضمان اجتماعي مستحق التحويل", v: p.socialSecurityPayable },
      { label: "مخصص نهاية الخدمة", v: p.eosProvision },
      { label: "صندوق الصدقات المستحقة للصرف", v: p.sadaqahPayable },
      { label: "مخصص فريضة الزكاة المستحقة", v: p.zakatPayable },
      { label: "مستحق علينا للفروع الأخرى", v: p.dueToBranches },
    ].filter((r) => !D(r.v).isZero());
    return { assets, liabilities };
  }, [p]);

  // مراجعة PR #495 — إفصاحٌ نصّي عن البندين اللذين يسهل أن يُقرآ خطأً: الجزء المستبعَد من عهدة
  // المناديب (لأنّه ذمّةُ عميلٍ محسوبةٌ سلفاً — منعُ ازدواج)، وحصّة عرابين الطلبات المحفوظة.
  const disclosure = p
    ? [
        D(p.deliveryFloatCustomerBacked).gt(0)
          ? `من عهدة المناديب ${fmtAr(p.deliveryFloatCustomerBacked)} مدعومةٌ بذمّة عميلٍ مسجَّل ⇒ معروضةٌ ضمن «الذمم المدينة» ولا تُحتسب أصلاً مرّتين.`
          : "",
        D(p.draftAdvances).gt(0)
          ? `ومن «سُلف العملاء» ${fmtAr(p.draftAdvances)} عرابينُ طلباتٍ محفوظةٍ ما زالت مفتوحة.`
          : "",
        !D(p.fulfillmentPassThroughLiability).isZero()
          ? "المبالغ بالنيابة التزام للمستفيد وليست إيراداً للمكتبة؛ سدادها يبرئ الالتزام دون مصروف جديد."
          : "",
        !D(p.fulfillmentDeferredRevenue).isZero()
          ? "الخدمات المقبوضة غير المكتملة التزام مؤجل، ولا تتحول إلى إيراد إلا عند إثبات الإكمال."
          : "",
        !D(p.fulfillmentCustomerCredit).isZero()
          ? "فائض القبض مال مستحق للعميل خارج الذمة التجارية، ولا يرفع إيراد الخدمة."
          : "",
        !D(p.fulfillmentPayeeLiability).isZero()
          ? "مستحقات المتعهدين هنا تستبعد الموردين؛ مستحقات المورد تظهر ضمن الذمم الدائنة مرة واحدة."
          : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";
  // عند تفعيل الدفتر المزدوج: هذه لقطةٌ تشغيليّة بحقوقٍ موازَنةٍ بالإجبار؛ الميزانية المُدقّقة
  // المشتقّة من الدفتر (حقوقٌ حقيقيّة لا مُجبَرة) في شاشة «الدليل المحاسبي النظاميّ».
  const activeLedgerNote =
    p?.accountingMode === "ACTIVE"
      ? "الدفتر المزدوج مُفعَّل: حقوق الملكية هنا موازنةُ إجبار (أصول − خصوم)؛ الميزانية المُدقّقة المشتقّة من الدفتر في شاشة «الدليل المحاسبي النظاميّ»."
      : "";
  const fullNote = [
    NOTE,
    disclosure,
    activeLedgerNote,
    inventorySourceLabel ? `مصدر تقييم المخزون: ${inventorySourceLabel}.` : "",
    p?.historicalNote ?? "",
    p?.interbranchNote ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const kpis: KpiItem[] = p
    ? [
        { label: "إجمالي الأصول", value: fmtAr(p.totalAssets), tone: "info" },
        {
          label: "إجمالي الخصوم",
          value: fmtAr(p.totalLiabilities),
          tone: "warning",
        },
        {
          label: "حقوق الملكية",
          value: fmtAr(p.equity),
          tone: D(p.equity).gte(0) ? "positive" : "negative",
        },
      ]
    : [];

  const branchLabel = branchId
    ? (branches.data?.find((b) => b.id === branchId)?.name ?? String(branchId))
    : "الكل (الشركة)";

  function flatRows() {
    if (!p || !sections) return [] as { label: string; amount: string }[];
    return [
      { label: "الأصول", amount: "" },
      ...sections.assets.map((r) => ({
        label: `— ${r.label}`,
        amount: p ? r.v : "",
      })),
      { label: "إجمالي الأصول", amount: p.totalAssets },
      { label: "الخصوم", amount: "" },
      ...sections.liabilities.map((r) => ({
        label: `— ${r.label}`,
        amount: r.v,
      })),
      { label: "إجمالي الخصوم", amount: p.totalLiabilities },
      {
        // عند تفعيل الدفتر: يحمل التصدير والطباعة تصريحَ أنّ الحقوق موازنةُ إجبار لا اشتقاقٌ من
        // الدفتر (الميزانية المُدقّقة في الدليل المحاسبي النظاميّ) — لا يصل رقمُ الإجبار بلا إفصاح.
        label:
          p.accountingMode === "ACTIVE"
            ? "حقوق الملكية (موازنةُ إجبار — الميزانية المُدقّقة في الدليل المحاسبي النظاميّ)"
            : "حقوق الملكية (مشتقّة)",
        amount: p.equity,
      },
    ];
  }

  function onExport() {
    if (!p) return;
    const reportDate = p.asOf || todayYmd();
    exportRows(flatRows(), {
      filename: `الميزانية-العمومية-${reportDate}-${branchId || "الشركة"}`,
      title: "الميزانية العمومية",
      meta: [
        { label: "كما في", value: reportDate },
        { label: "الفرع", value: branchLabel },
        {
          label: "أساس التقرير",
          value: `ميزانية تشغيلية مشتقّة — وضع الدفتر ${p.accountingMode}`,
        },
        { label: "مصدر تقييم المخزون", value: inventorySourceLabel },
        ...(inventoryValuation?.capturedAt
          ? [
              {
                label: "وقت التقاط المخزون",
                value: inventoryValuation.capturedAt,
              },
            ]
          : []),
        { label: "ملاحظات التقرير", value: fullNote },
      ],
      columns: [
        { key: "label", header: "البند" },
        {
          key: "amount",
          header: "القيمة",
          map: (r) => (r.amount === "" ? "" : toExcelMoney(r.amount)),
        },
      ],
    });
  }

  function onPrint() {
    if (!p) return;
    printReportDoc({
      title: "الميزانية العمومية",
      headerExtra: [
        {
          label: "كما في",
          value: p.asOf
            ? fmtDate(new Date(`${p.asOf}T00:00:00`))
            : fmtDate(new Date()),
        },
        { label: "الفرع", value: branchLabel },
      ],
      note: fullNote,
      columns: [
        { key: "label", label: "البند" },
        { key: "amount", label: "القيمة", align: "left" },
      ],
      rows: flatRows().map((r) => ({
        label: r.label,
        amount: r.amount === "" ? "" : fmtAr(r.amount),
      })),
      showIndex: false,
      summary: [
        { label: "إجمالي الأصول", value: fmtAr(p.totalAssets) },
        { label: "إجمالي الخصوم", value: fmtAr(p.totalLiabilities) },
        {
          label: "حقوق الملكية",
          value: fmtAr(p.equity),
          large: true,
          bold: true,
        },
      ],
    });
  }

  return (
    <ReportShell
      title="الميزانية العمومية"
      description="لقطة مبسّطة: أصول / خصوم / حقوق ملكية."
      note={fullNote}
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={!p}
      printDisabled={!p}
      filters={
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="balance-sheet-branch" className="text-2xs text-muted-foreground">الفرع</label>
            <AppSelect
              id="balance-sheet-branch"
              aria-label="الفرع"
              className="h-9"
              value={String(branchId)}
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
            >
              <option value="">الكل (الشركة)</option>
              {branches.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="balancesheet-asof" className="text-2xs text-muted-foreground">
              كما في تاريخ
            </label>
            <Input
              id="balancesheet-asof"
              type="date"
              dir="ltr"
              value={asOf}
              max={todayYmd()}
              onChange={(e) => setAsOf(e.target.value)}
              className="h-9 w-40"
            />
            {asOf && inventoryValuation && (
              <span
                className={`text-2xs rounded-md px-1.5 py-0.5 font-semibold ${
                  inventoryValuation.source === "SNAPSHOT"
                    ? "badge-status-active"
                    : "badge-stock-low"
                }`}
                title={
                  inventoryValuation.source === "SNAPSHOT"
                    ? "المخزون مقروءٌ من لقطة رسمية التُقطت عند إقفال الفترة — الرقم غير قابلٍ للتغيّر رجعياً."
                    : "لا لقطةَ رسمية لهذا التاريخ — المخزون مقروءٌ حيّاً من مخزون اليوم، فالرقم قد يتغيّر بأيّ حركةٍ لاحقة."
                }
              >
                المخزون: {inventorySourceLabel}
              </span>
            )}
          </div>
        </div>
      }
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm">
        <div className="flex items-center gap-2">
          <FileCheck2 className="size-4 text-primary" aria-hidden />
          <span>
            تتوفر الميزانية العمومية الرسمية وميزان المراجعة وفق النظام المحاسبي
            الموحد العراقي.
          </span>
        </div>
        <Link href="/statutory-accounting">
          <span className="font-semibold text-primary underline underline-offset-4 hover:opacity-80">
            الانتقال إلى الدليل والقوائم النظامية
          </span>
        </Link>
      </div>

      {q.isLoading || q.isError || !p || !sections ? (
        <Card>
          <CardContent className="p-0">
            {q.isLoading ? (
              <LoadingState />
            ) : q.isError ? (
              <ErrorState
                message="تعذّر تحميل التقرير."
                onRetry={() => void q.refetch()}
              />
            ) : (
              <div className="p-8 text-center text-sm text-muted-foreground">
                لا بيانات.
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <SectionCard
            title="الأصول"
            rows={sections.assets}
            total={p.totalAssets}
            totalLabel="إجمالي الأصول"
            tone="pos"
          />
          <div className="space-y-4">
            <SectionCard
              title="الخصوم"
              rows={sections.liabilities}
              total={p.totalLiabilities}
              totalLabel="إجمالي الخصوم"
              tone="warn"
            />
            <Card>
              <CardContent className="flex items-center justify-between p-4">
                <span className="font-bold">حقوق الملكية (مشتقّة)</span>
                <span
                  className={`text-xl font-bold tabular-nums ${D(p.equity).gte(0) ? "text-money-positive" : "text-money-negative"}`}
                  dir="ltr"
                >
                  {fmtAr(p.equity)}
                </span>
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </ReportShell>
  );
}

/** سطرُ قسمٍ في الميزانية (أصل أو خصم) — تسمية البند وقيمته نصّاً. */
type SectionRow = { label: string; v: string };

function SectionCard({
  title,
  rows,
  total,
  totalLabel,
  tone,
}: {
  // اسمُ النغمة دلاليّ لا لونيّ («pos/warn» لا «emerald/amber») — الاسمُ اللونيّ يُغري بإعادة
  // إدخال صنفٍ خامّ عند أوّل تعديل، بينما الرسم فعلياً يخرج من توكنَي --sem-pos/--sem-warn.
  title: string;
  rows: SectionRow[];
  total: string;
  totalLabel: string;
  tone: "pos" | "warn";
}) {
  // الإجمالي في `<tfoot>` عبر `footer` على الأعمدة — يبقى محاذياً لعموده (لا سطرَ ملخّصٍ حرّ).
  const columns = useMemo<ColumnDef<SectionRow, unknown>[]>(
    () => [
      {
        id: "label",
        header: "البند",
        accessorFn: (r) => r.label,
        meta: { width: "wide", wrap: true },
        cell: ({ row }) => row.original.label,
        footer: () => totalLabel,
      },
      {
        id: "amount",
        header: "القيمة",
        accessorFn: (r) => fmtAr(r.v),
        meta: { kind: "money" },
        cell: ({ row }) => fmtAr(row.original.v),
        footer: () => fmtAr(total),
      },
    ],
    [total, totalLabel],
  );

  return (
    <Card>
      <CardContent className="p-0">
        <div
          className={`px-4 py-2.5 font-semibold border-b ${tone === "pos" ? "text-[var(--sem-pos)]" : "text-[var(--sem-warn)]"}`}
        >
          {title}
        </div>
        {/* قسمٌ مُضمَّن في بطاقةٍ تحمل عنوانه ⇒ بلا شريط حالةٍ ولا بحثٍ ولا ترقيم. */}
        <DataTable<SectionRow>
          embedded
          searchable={false}
          bounded={false}
          pageSize={Infinity}
          columns={columns}
          data={rows}
          emptyText="—"
        />
        {/* الإجماليّ يبقى مرئياً حتى على قسمٍ فارغ: DataTable لا يرسم ذيلاً فوق صفر صفوف،
            والجدول الخامّ كان يعرض صفَّ الإجمالي دائماً. */}
        {rows.length === 0 && (
          <div className="flex items-center justify-between gap-3 border-t-2 border-border bg-muted/40 px-[var(--ui-table-cell-inline)] py-2.5 text-sm font-bold">
            <span>{totalLabel}</span>
            <span className="tabular-nums" dir="ltr">
              {fmtAr(total)}
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
