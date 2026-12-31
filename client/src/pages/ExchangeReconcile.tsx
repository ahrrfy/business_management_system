import { EXCHANGE_TRANSACTION_LABEL as TYPE_AR } from "@shared/exchangeTerms";
// تبويب «مطابقة الأرصدة» — مقارنة رصيدنا الدفتري (حتى تاريخ قطع) برصيد كشف الصيرفة + البنود المعلّقة.
// قراءة فقط: أي فرق حقيقي يُسوّى لاحقاً بقيد تصحيح يدوي صريح (لا تسوية صامتة).
import { useCallback, useMemo, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Scale as ScaleIcon, CheckCircle2, AlertTriangle, FileSpreadsheet, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtDateTime } from "@/lib/date";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { D, fmtAr } from "@/lib/money";
import { isSignedMoneyStr, selectCls, type ExchangeRow } from "@/components/exchange/shared";
import { exportSheets, type SheetSpec } from "@/lib/export";
import { printExchangeReconcileDoc } from "@/lib/printing/printExchangeStatement";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";



type Params = { exchangeHouseId: number; statedBalanceIqd: string; statedBalanceUsd: string; asOfDate?: string };

/** صفُّ بندٍ معلّق كما يصله من العقد (قيمٌ نصّية) — نفس الشكل الذي كان يُصيَّر خامّاً. */
type PendingRow = Record<string, string>;

/** الصفر يُعرض شرطةً لا «0»: البند إمّا بالدينار أو بالدولار، وصفرُ العملة الأخرى ليس مبلغاً. */
const dash = (v: string) => (D(v).isZero() ? "—" : fmtAr(v));

const pendingColumns: ColumnDef<PendingRow, unknown>[] = [
  { id: "txnNumber", header: "الرقم", accessorFn: (p) => p.txnNumber, meta: { kind: "code" }, cell: ({ row }) => row.original.txnNumber },
  // التسمية العربية لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
  { id: "type", header: "النوع", accessorFn: (p) => TYPE_AR[p.type] ?? p.type, cell: ({ row }) => TYPE_AR[row.original.type] ?? row.original.type },
  { id: "iqdAmount", header: "دينار", accessorFn: (p) => dash(p.iqdAmount), meta: { kind: "money" }, cell: ({ row }) => dash(row.original.iqdAmount) },
  { id: "usdAmount", header: "دولار", accessorFn: (p) => dash(p.usdAmount), meta: { kind: "money" }, cell: ({ row }) => dash(row.original.usdAmount) },
  {
    id: "createdAt",
    header: "التاريخ",
    accessorFn: (p) => fmtDateTime(p.createdAt),
    meta: { kind: "datetime" },
    cell: ({ row }) => <span className="text-xs text-muted-foreground">{fmtDateTime(row.original.createdAt)}</span>,
  },
];

export default function ExchangeReconcile() {
  const me = trpc.auth.me.useQuery();
  const houses = trpc.exchange.list.useQuery({ limit: 200, offset: 0 });
  const [houseId, setHouseId] = useState(0);
  const [statedIqd, setStatedIqd] = useState("");
  const [statedUsd, setStatedUsd] = useState("");
  const [asOf, setAsOf] = useState("");
  const [params, setParams] = useState<Params | null>(null);
  const [pendingQuery, setPendingQuery] = useState("");

  const houseRows = (houses.data ?? []) as ExchangeRow[];
  const rec = trpc.exchange.reconcile.useQuery(params!, { enabled: !!params });

  const run = () => {
    if (!houseId) { notify.err("اختر صيرفة"); return; }
    if (!isSignedMoneyStr(statedIqd || "0") || !isSignedMoneyStr(statedUsd || "0")) { notify.err("أدخل أرصدة صحيحة (يُقبل السالب حين نَدين للصيرفة)"); return; }
    setParams({
      exchangeHouseId: houseId,
      statedBalanceIqd: statedIqd || "0",
      statedBalanceUsd: statedUsd || "0",
      asOfDate: asOf || undefined,
    });
  };

  const r = rec.data;
  const house = houseRows.find((h) => h.id === houseId);

  const printReconcileDoc = useCallback(() => {
    if (!r || !house) return;
    if (r.truncated) {
      notify.err("تجاوزت البنود المعلقة 500 حركة؛ اختر تاريخ قطع أحدث لطباعة محضر مكتمل.");
      return;
    }
    if (!reservePrintWindow()) {
      notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      return;
    }
    const ok = printExchangeReconcileDoc({
      houseName: house.name,
      asOfDate: asOf || undefined,
      ourBalanceIqd: r.ourBalanceIqd,
      statedBalanceIqd: r.statedBalanceIqd,
      diffIqd: r.diffIqd,
      ourBalanceUsd: r.ourBalanceUsd,
      statedBalanceUsd: r.statedBalanceUsd,
      diffUsd: r.diffUsd,
      matched: r.matched,
      pending: (r.pending as PendingRow[]).map((p) => ({
        txnNumber: p.txnNumber,
        typeLabel: TYPE_AR[p.type] ?? p.type,
        iqdAmount: p.iqdAmount,
        usdAmount: p.usdAmount,
        createdAt: fmtDateTime(p.createdAt),
      })),
      printedByName: me.data?.name || "المحاسب",
      printRequestedAt: fmtDateTime(new Date()),
    });
    if (!ok) {
      releaseReservedPrintWindow();
      notify.err("تعذّر فتح نافذة الطباعة — تأكّد من السماح بالنوافذ المنبثقة.");
    }
  }, [r, house, asOf, me.data?.name]);

  const exportReconcileExcel = useCallback(() => {
    if (!r || !house) return;
    if (r.truncated) {
      notify.err("تجاوزت البنود المعلقة 500 حركة؛ اختر تاريخ قطع أحدث لتصدير محضر مكتمل.");
      return;
    }
    const sheets: SheetSpec[] = [];

    const summaryRows = [
      {
        item: "حساب الدينار العراقي",
        our: Number(r.ourBalanceIqd),
        stated: Number(r.statedBalanceIqd),
        diff: Number(r.diffIqd),
        status: D(r.diffIqd).isZero() ? "مطابق" : "غير مطابق",
      },
      {
        item: "حساب الدولار الأمريكي",
        our: Number(r.ourBalanceUsd),
        stated: Number(r.statedBalanceUsd),
        diff: Number(r.diffUsd),
        status: D(r.diffUsd).isZero() ? "مطابق" : "غير مطابق",
      },
    ];
    sheets.push({
      sheetName: "مقارنة الأرصدة",
      title: `محضر مطابقة رصيد صيرفة — ${house.name}`,
      columns: [
        { key: "item", header: "البيان والعملة" },
        { key: "our", header: "رصيدنا الدفتري", money: true },
        { key: "stated", header: "رصيد كشف الصيرفة", money: true },
        { key: "diff", header: "فارق المطابقة", money: true },
        { key: "status", header: "الحالة" },
      ],
      rows: summaryRows,
    });

    const pendingList = (r.pending as PendingRow[]).map((p) => ({
      txnNumber: p.txnNumber,
      type: TYPE_AR[p.type] ?? p.type,
      iqdAmount: Number(p.iqdAmount || 0),
      usdAmount: Number(p.usdAmount || 0),
      createdAt: fmtDateTime(p.createdAt),
    }));
    sheets.push({
      sheetName: "البنود المعلقة",
      title: `البنود المعلقة بعد تاريخ القطع — ${house.name}`,
      columns: [
        { key: "txnNumber", header: "رقم الحركة" },
        { key: "type", header: "نوع العملية" },
        { key: "iqdAmount", header: "دينار (د.ع)", money: true },
        { key: "usdAmount", header: "دولار ($)", money: true },
        { key: "createdAt", header: "تاريخ العملية" },
      ],
      rows: pendingList,
      totalsRow: {
        txnNumber: "الإجمالي",
        iqdAmount: pendingList.reduce((acc, p) => acc + p.iqdAmount, 0),
        usdAmount: pendingList.reduce((acc, p) => acc + p.usdAmount, 0),
      },
    });

    exportSheets(`محضر-مطابقة-صيرفة-${house.name}`, sheets);
  }, [r, house]);

  const filteredPending = useMemo(() => {
    const list = (r?.pending ?? []) as PendingRow[];
    const q = pendingQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        (p.txnNumber ?? "").toLowerCase().includes(q) ||
        (TYPE_AR[p.type] ?? p.type ?? "").toLowerCase().includes(q),
    );
  }, [r?.pending, pendingQuery]);

  const metrics = r
    ? [
        { label: "رصيدنا (دينار)", value: fmtAr(r.ourBalanceIqd), negative: false },
        { label: "رصيدهم (دينار)", value: fmtAr(r.statedBalanceIqd), negative: false },
        { label: "الفرق (دينار)", value: fmtAr(r.diffIqd), negative: !D(r.diffIqd).isZero() },
        { label: "رصيدنا (دولار)", value: fmtAr(r.ourBalanceUsd), negative: false },
        { label: "رصيدهم (دولار)", value: fmtAr(r.statedBalanceUsd), negative: false },
        { label: "الفرق (دولار)", value: fmtAr(r.diffUsd), negative: !D(r.diffUsd).isZero() },
      ]
    : [];

  return (
    <div className="space-y-2.5" dir="rtl">
      <PageHeader
        icon={<ScaleIcon className="h-5 w-5 text-primary" />}
        title="مطابقة أرصدة الصيرفة"
        description="مقارنة الرصيد الدفتري بكشف الصيرفة ورصد البنود المعلقة."
        actions={
          r ? (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={r.truncated === true}
                onClick={printReconcileDoc}
              >
                <Printer className="size-4" aria-hidden />
                طباعة / PDF المحضر
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={r.truncated === true}
                onClick={exportReconcileExcel}
              >
                <FileSpreadsheet className="size-4" aria-hidden />
                تصدير Excel
              </Button>
            </div>
          ) : null
        }
      />

      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border/75 bg-muted/35 px-3 py-2">
        <div className="min-w-44 flex-1">
          <label htmlFor="exchange-rec-house" className="text-2xs text-muted-foreground mb-0.5 block">الصيرفة</label>
          <AppSelect id="exchange-rec-house" aria-label="الصيرفة" className={`${selectCls} w-full h-8 text-xs`} value={String(houseId)} onValueChange={(value) => setHouseId(Number(value))}>
            <option value={0}>— اختر —</option>
            {houseRows.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </AppSelect>
        </div>
        <div className="w-36">
          <label htmlFor="exch-rec-iqd" className="text-2xs text-muted-foreground mb-0.5 block">رصيد كشفهم (دينار)</label>
          <MoneyInput id="exch-rec-iqd" ariaLabel="رصيد كشفهم بالدينار" value={statedIqd} onChange={setStatedIqd} allowNegative placeholder="0.00" className="h-8 text-xs" />
        </div>
        <div className="w-36">
          <label htmlFor="exch-rec-usd" className="text-2xs text-muted-foreground mb-0.5 block">رصيد كشفهم (دولار)</label>
          <MoneyInput id="exch-rec-usd" ariaLabel="رصيد كشفهم بالدولار" value={statedUsd} onChange={setStatedUsd} allowNegative placeholder="0.00" className="h-8 text-xs" />
        </div>
        <div className="w-36">
          <label htmlFor="exch-rec-asof" className="text-2xs text-muted-foreground mb-0.5 block">حتى تاريخ (اختياري)</label>
          <Input id="exch-rec-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="h-8 text-xs" dir="ltr" />
        </div>
        <Button onClick={run} disabled={rec.isFetching} size="sm" className="gap-1.5 h-8 text-xs">
          <ScaleIcon className="h-3.5 w-3.5" aria-hidden />{rec.isFetching ? "جارٍ…" : "تحقق من المطابقة"}
        </Button>
      </div>

      {rec.isError && (
        <ErrorState
          message={rec.error?.message || "تعذّر جلب بيانات المطابقة."}
          onRetry={() => void rec.refetch()}
        />
      )}

      {r && (
        <>
          <Card className={`py-2 px-3 gap-1.5 ${r.matched ? "border-[var(--sem-pos)]/40" : "border-[var(--sem-neg)]/40"}`}>
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              {r.matched ? (
                <><CheckCircle2 className="h-3.5 w-3.5 text-money-positive shrink-0" aria-hidden /> الأرصدة مطابقة</>
              ) : (
                <><AlertTriangle className="h-3.5 w-3.5 text-money-negative shrink-0" aria-hidden /> يوجد فرق — راجع البنود المعلقة قبل أي قيد تصحيح</>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-3 gap-y-1.5 border-t border-border/60 pt-1.5">
              {metrics.map((m) => (
                <div key={m.label} className="min-w-0">
                  <div className="text-2xs text-muted-foreground truncate leading-tight">{m.label}</div>
                  <div
                    className={`text-sm font-bold tabular-nums leading-snug ${m.negative ? "text-money-negative" : "text-foreground"}`}
                    dir="ltr"
                  >
                    {m.value}
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card className="overflow-hidden py-0 gap-0">
            {r.truncated && (
              <div
                role="alert"
                className="border-b border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]"
              >
                يوجد أكثر من 500 حركة معلقة بعد تاريخ القطع؛ أُوقفت الطباعة والتصدير لمنع إخراج محضر ناقص. اختر تاريخ قطع أحدث في حقل «حتى تاريخ» ثم أعد التحقق.
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-3 py-1.5">
              <div className="text-xs font-bold">
                بنود معلقة بعد تاريخ القطع ({filteredPending.length} من {r.pending.length}{r.truncated ? "+" : ""})
              </div>
              {r.pending.length > 0 && (
                <div className="w-56 sm:w-64">
                  <UnifiedSearchInput
                    barcode={false}
                    debounceMs={0}
                    value={pendingQuery}
                    onChange={setPendingQuery}
                    placeholder="بحث برقم الحركة أو نوع العملية..."
                    className="h-7.5 text-xs"
                  />
                </div>
              )}
            </div>
            <DataTable<PendingRow>
              embedded
              searchable={false}
              bounded={false}
              pageSize={50}
              data={filteredPending}
              externalFiltersActive={pendingQuery.trim() !== ""}
              columns={pendingColumns}
              emptyText="لا بنود معلقة بعد تاريخ القطع."
            />
          </Card>
        </>
      )}
    </div>
  );
}
