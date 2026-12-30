import { EXCHANGE_TRANSACTION_LABEL as TYPE_AR } from "@shared/exchangeTerms";
// تبويب «كشف الحساب» — حركات الصيرفة بعملتيها + رصيد جارٍ (لقطة بعد كل عملية) + ملخّص.
import { useCallback, useMemo, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { type ColumnDef } from "@tanstack/react-table";
import { FileSpreadsheet, FileText, Printer, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/data-table/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { StatCard } from "@/components/StatCard";
import { fmtDateTime } from "@/lib/date";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D, fmtAr } from "@/lib/money";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { selectCls, type ExchangeRow } from "@/components/exchange/shared";
import { RowActions, type RowAction } from "@/components/list";
import { printExchangeSlipSmart, type ExchangeSlipData } from "@/lib/printing/printExchangeSlip";
import { printExchangeStatementDoc } from "@/lib/printing/printExchangeStatement";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { usePrintAudit } from "@/hooks/usePrintAudit";
import { exportSheets, type SheetSpec } from "@/lib/export";



type TxnRow = {
  id: number;
  txnNumber: string;
  type: string;
  currency: string;
  iqdAmount: string;
  usdAmount: string;
  exchangeRate: string;
  commission: string;
  fxDiff: string;
  commissionIqd: string;
  supplierName: string | null;
  voucherNumber: string | null;
  balanceIqdAfter: string;
  balanceUsdAfter: string;
  status: string;
  notes: string | null;
  createdAt: string;
  createdByName: string | null;
  branchName: string | null;
};

const fmtDT = (d: string) => fmtDateTime(d);

/**
 * صفُّ الحيازة الدولارية الفعلية لكل فرع — مُعلَنٌ صراحةً لا مُشتقّاً بالفهرسة.
 *
 * ⚠️ `RouterOutputs["exchange"]["statement"]["…"]` **لا يعمل**: مخرَجُ هذا الإجراء عميقٌ
 * بما يكفي لتتحلّل عندَه استنتاجاتُ tsc، فتفشل الفهرسةُ على **كلّ** مفتاح (`transactions`
 * و`summary` كذلك) بينما الطباعةُ في رسالة الخطأ تُظهر المفاتيح موجودة. حالةٌ قائمة في
 * المستودع لا تخصّ هذا التحويل — والوصولُ بالنقطة (`st.data.physicalUsdByBranch`) يعمل.
 * المصدر: `physicalUsdByBranch` في [statement.ts](server/services/exchange/statement.ts).
 */
type PhysicalUsdRow = {
  branchId: number;
  branchName: string;
  quantityUsd: string;
  carryingIqd: string;
  wavgRate: string;
};

const physicalUsdColumns: ColumnDef<PhysicalUsdRow, unknown>[] = [
  { id: "branch", header: "الفرع", accessorFn: (r) => r.branchName, meta: { width: "wide" }, cell: ({ row }) => row.original.branchName },
  { id: "quantityUsd", header: "الكمية الفعلية ($)", accessorFn: (r) => fmtAr(r.quantityUsd), meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.quantityUsd) },
  { id: "carryingIqd", header: "القيمة الدفترية (د.ع)", accessorFn: (r) => fmtAr(r.carryingIqd), meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.carryingIqd) },
  { id: "wavgRate", header: "متوسط الكلفة للعرض", accessorFn: (r) => fmtAr(r.wavgRate), meta: { kind: "money" }, cell: ({ row }) => fmtAr(row.original.wavgRate) },
];

export default function ExchangeStatement() {
  const me = trpc.auth.me.useQuery();
  const houses = trpc.exchange.list.useQuery({ limit: 200, offset: 0 });
  const [houseId, setHouseId] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rowLimit, setRowLimit] = useState(500);

  const houseRows = (houses.data ?? []) as ExchangeRow[];
  const st = trpc.exchange.statement.useQuery(
    { exchangeHouseId: houseId, from: from || undefined, to: to || undefined, limit: rowLimit },
    { enabled: houseId > 0 },
  );
  const printAudit = usePrintAudit();


  // عكس عملية صيرفة خاطئة (فصل مهام خادميّ: مُنشئ ≠ مُنفِّذ). يُعيد الأرصدة وWAVG وذمّة المورد،
  // ويستثني العملية من إجماليات الكشف. تأكيدٌ صريح لأنه إجراءٌ ماليّ لا يُتراجَع عنه.
  const utils = trpc.useUtils();
  const reverseMut = trpc.exchange.reverse.useMutation({
    onSuccess: (r) => {
      void utils.exchange.statement.invalidate();
      void utils.exchange.list.invalidate();
      notify.ok(`عُكِست العملية ${r.txnNumber}`);
    },
    onError: (e) => notify.err(e.message),
  });
  const doReverse = useCallback(
    async (txnId: number, txnNumber: string) => {
      const ok = await confirm({
        variant: "danger",
        title: "عكس عملية صيرفة",
        description: `ستُعكَس العملية ${txnNumber}: تُعاد أرصدة المحفظة وذمّة المورد (إن وُجدت) والنقد، وتُستثنى من إجماليات الكشف. لا يمكن التراجع، ويلزم منفِّذٌ غير مُنشئ العملية (فصل المهام).`,
        confirmText: "عكس العملية",
      });
      if (ok) reverseMut.mutate({ txnId });
    },
    [reverseMut],
  );

  // طباعة سند العملية (حراري ٨٠مم أو A4) — متاحة لكل الأصناف بما فيها المعكوسة/الافتتاحية (توثيق).
  const doPrint = useCallback(
    async (t: TxnRow, mode: "thermal" | "a4") => {
      const house = houseRows.find((h) => h.id === houseId);
      if (!house) return;
      if (mode === "a4" && !reservePrintWindow()) return notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      const baseData: ExchangeSlipData = {
        txnNumber: t.txnNumber,
        type: t.type as ExchangeSlipData["type"],
        currency: t.currency as ExchangeSlipData["currency"],
        status: t.status as ExchangeSlipData["status"],
        createdAt: fmtDT(t.createdAt),
        houseName: house.name,
        housePhone: house.phone,
        branchName: t.branchName,
        createdByName: t.createdByName,
        iqdAmount: t.iqdAmount,
        usdAmount: t.usdAmount,
        exchangeRate: t.exchangeRate,
        commission: t.commission,
        fxDiff: t.fxDiff,
        supplierName: t.supplierName,
        voucherNumber: t.voucherNumber,
        balanceIqdAfter: t.balanceIqdAfter,
        balanceUsdAfter: t.balanceUsdAfter,
        notes: t.notes,
      };
      try {
        const result = await printAudit.run({
          documentType: "EXCHANGE_TRANSACTION",
          documentId: t.id,
          channel: mode === "a4" ? "PDF" : "THERMAL",
          open: async (audit) => {
            const data = { ...baseData, printedByName: audit.actorName, printRequestedAt: fmtDateTime(audit.requestedAt) };
            const res = await printExchangeSlipSmart(data, mode);
            return "ok" in res ? res.ok : res;
          },
        });
        if (typeof result === "boolean" && !result) notify.err("تعذّر فتح نافذة الطباعة — تأكّد من السماح بالنوافذ المنبثقة.");
      } catch (error) {
        releaseReservedPrintWindow();
        notify.err(error instanceof Error ? error.message : "تعذّر تسجيل طلب الطباعة");
      }
    },
    [houseRows, houseId, printAudit],
  );

  const cols: ColumnDef<TxnRow>[] = useMemo(
    () => [
      { header: "التاريخ", accessorKey: "createdAt", cell: ({ row }) => <span dir="ltr" className="text-xs text-muted-foreground">{fmtDT(row.original.createdAt)}</span> },
      { header: "الرقم", accessorKey: "txnNumber", cell: ({ row }) => <span dir="ltr" className="text-xs">{row.original.txnNumber}</span> },
      { header: "النوع", accessorKey: "type", cell: ({ row }) => TYPE_AR[row.original.type] ?? row.original.type },
      { header: "المورد / الطرف", accessorKey: "supplierName", cell: ({ row }) => <span className="text-xs font-medium">{row.original.supplierName ?? "—"}</span> },
      { header: "مبلغ ديناري / قيمة دفترية (د.ع)", accessorKey: "iqdAmount", cell: ({ row }) => <span dir="ltr" className="tabular-nums">{D(row.original.iqdAmount).isZero() ? "—" : fmtAr(row.original.iqdAmount)}</span> },
      { header: "دولار", accessorKey: "usdAmount", cell: ({ row }) => <span dir="ltr" className="tabular-nums">{D(row.original.usdAmount).isZero() ? "—" : fmtAr(row.original.usdAmount)}</span> },
      {
        header: "فرق الصرف", accessorKey: "fxDiff",
        cell: ({ row }) => {
          const v = D(row.original.fxDiff);
          if (v.isZero()) return <span className="text-muted-foreground">—</span>;
          return <span dir="ltr" className={v.isNegative() ? "text-money-negative tabular-nums" : "text-money-positive tabular-nums"}>{fmtAr(v.toFixed(2))}</span>;
        },
      },
      { header: "عمولة", accessorKey: "commissionIqd", cell: ({ row }) => <span dir="ltr" className="tabular-nums text-xs">{D(row.original.commissionIqd).isZero() ? "—" : fmtAr(row.original.commissionIqd)}</span> },
      { header: "رصيد دينار", accessorKey: "balanceIqdAfter", cell: ({ row }) => <span dir="ltr" className="tabular-nums text-xs font-medium">{fmtAr(row.original.balanceIqdAfter)}</span> },
      { header: "رصيد دولار", accessorKey: "balanceUsdAfter", cell: ({ row }) => <span dir="ltr" className="tabular-nums text-xs font-medium">{fmtAr(row.original.balanceUsdAfter)}</span> },
      {
        header: "إجراء", id: "action",
        cell: ({ row }) => {
          const t = row.original;
          const canReverse = t.status === "ACTIVE" && t.type !== "OPENING";
          const actions: RowAction[] = [];
          if (canReverse) {
            actions.push({
              key: "reverse",
              kind: "reverse",
              label: "عكس",
              icon: Undo2,
              variant: "destructive",
              disabled: reverseMut.isPending,
              disabledReason: "توجد عملية عكس قيد التنفيذ",
              onSelect: () => void doReverse(t.id, t.txnNumber),
              gate: { roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
            });
          }
          actions.push({
            key: "print-thermal", kind: "print", label: "طباعة حرارية", icon: Printer,
            onSelect: () => void doPrint(t, "thermal"),
          });
          actions.push({
            key: "print-a4", kind: "print", label: "طباعة A4", icon: FileText,
            onSelect: () => void doPrint(t, "a4"),
          });
          return (
            <div className="flex items-center justify-center gap-2">
              {t.status === "REVERSED" && <span className="text-xs text-money-negative shrink-0">معكوسة</span>}
              <RowActions actions={actions} />
            </div>
          );
        },
      },
    ],
    [doReverse, doPrint, reverseMut.isPending],
  );

  const operation = useMemo(
    () => ({
      getOperation: (transaction: TxnRow) => ({
        actor: {
          name: transaction.createdByName,
          source: transaction.createdByName ? ("user" as const) : ("legacy" as const),
        },
        action: {
          code: `exchange.${transaction.type.toLowerCase()}`,
          label: TYPE_AR[transaction.type] ?? transaction.type,
        },
        subject: { type: "exchangeTransaction", label: "عملية صيرفة", id: transaction.txnNumber },
        at: transaction.createdAt,
      }),
      label: "تتبّع العملية",
    }),
    [],
  );

  const sum = st.data?.summary;

  const exportStatementExcel = useCallback(() => {
    const house = houseRows.find((h) => h.id === houseId);
    if (!house || !st.data || !sum) return;
    const txns = (st.data.transactions ?? []) as TxnRow[];
    const phys = (st.data.physicalUsdByBranch ?? []) as PhysicalUsdRow[];

    const sheets: SheetSpec<any>[] = [
      {
        sheetName: "كشف الحركات",
        title: `كشف حساب صيرفة — ${house.name}`,
        meta: [
          { label: "الصيرفة", value: house.name },
          { label: "الهاتف", value: house.phone || "—" },
          { label: "الفترة", value: `من ${from || "البداية"} إلى ${to || "الآن"}` },
          { label: "رصيد الدينار الحالي", value: `${fmtAr(sum.currentBalanceIqd)} د.ع` },
          { label: "رصيد الدولار الحالي", value: `${fmtAr(sum.currentBalanceUsd)} $` },
        ],
        columns: [
          { key: "createdAt", header: "التاريخ", map: (r: TxnRow) => fmtDT(r.createdAt) },
          { key: "txnNumber", header: "رقم الحركة" },
          { key: "type", header: "النوع", map: (r: TxnRow) => TYPE_AR[r.type] ?? r.type },
          { key: "supplierName", header: "المورد / الطرف", map: (r: TxnRow) => r.supplierName ?? "—" },
          { key: "branchName", header: "الفرع", map: (r: TxnRow) => r.branchName ?? "—" },
          { key: "createdByName", header: "المنفذ", map: (r: TxnRow) => r.createdByName ?? "—" },
          { key: "iqdAmount", header: "مبلغ ديناري / قيمة دفترية (د.ع)", money: true, map: (r: TxnRow) => Number(r.iqdAmount) },
          { key: "usdAmount", header: "دولار ($)", money: true, map: (r: TxnRow) => Number(r.usdAmount) },
          { key: "exchangeRate", header: "سعر الصرف", map: (r: TxnRow) => (D(r.exchangeRate).gt(0) ? Number(r.exchangeRate) : "") },
          { key: "fxDiff", header: "فرق الصرف (د.ع)", money: true, map: (r: TxnRow) => Number(r.fxDiff) },
          { key: "commissionIqd", header: "عمولة (د.ع)", money: true, map: (r: TxnRow) => Number(r.commissionIqd) },
          { key: "balanceIqdAfter", header: "رصيد دينار بعد الحركة", money: true, map: (r: TxnRow) => Number(r.balanceIqdAfter) },
          { key: "balanceUsdAfter", header: "رصيد دولار بعد الحركة", money: true, map: (r: TxnRow) => Number(r.balanceUsdAfter) },
          { key: "status", header: "الحالة", map: (r: TxnRow) => (r.status === "ACTIVE" ? "نافذة" : r.status === "REVERSED" ? "معكوسة" : "بانتظار الاعتماد") },
          { key: "voucherNumber", header: "سند الصرف المرتبط", map: (r: TxnRow) => r.voucherNumber ?? "—" },
          { key: "notes", header: "ملاحظات", map: (r: TxnRow) => r.notes ?? "" },
        ],
        rows: txns,
        totalsRow: {
          txnNumber: "الرصيد الختامي واجمالي الفروق والعمولات",
          fxDiff: D(sum.totalFxDiff || 0).toNumber(),
          commissionIqd: D(sum.totalFeesIqd || 0).toNumber(),
          balanceIqdAfter: D(sum.currentBalanceIqd || 0).toNumber(),
          balanceUsdAfter: D(sum.currentBalanceUsd || 0).toNumber(),
        },
      },
    ];

    if (phys.length > 0) {
      sheets.push({
        sheetName: "النقد الدولاري بالفرع",
        title: `النقد الدولاري الفعلي حسب الفرع — ${house.name}`,
        columns: [
          { key: "branchName", header: "الفرع" },
          { key: "quantityUsd", header: "الكمية الفعلية ($)", money: true, map: (r: PhysicalUsdRow) => Number(r.quantityUsd) },
          { key: "carryingIqd", header: "القيمة الدفترية (د.ع)", money: true, map: (r: PhysicalUsdRow) => Number(r.carryingIqd) },
          { key: "wavgRate", header: "متوسط الكلفة للعرض", map: (r: PhysicalUsdRow) => Number(r.wavgRate) },
        ],
        rows: phys,
      });
    }

    sheets.push({
      sheetName: "ملخص الأرصدة والتعامل",
      title: `ملخص حركة وأرصدة الصيرفة — ${house.name}`,
      columns: [
        { key: "indicator", header: "المؤشر المالي" },
        { key: "amount", header: "القيمة", money: true, map: (r: any) => Number(r.amount) },
        { key: "unit", header: "العملة / الوحدة" },
        { key: "note", header: "البيان / التوضيح" },
      ],
      rows: [
        { indicator: "حساب الصيرفة — دينار", amount: sum.currentBalanceIqd, unit: "د.ع", note: "شركة ككل" },
        { indicator: "حساب الصيرفة — دولار", amount: sum.currentBalanceUsd, unit: "$", note: "رصيد دفتري للشركة ككل" },
        { indicator: "الرصيد الدفتري المطابق", amount: sum.currentControlCarryingIqd, unit: "د.ع", note: "ليست نقداً فعلياً" },
        { indicator: "ذمة الصيرفة المدينة — دينار", amount: sum.iqdControlReceivableIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "ذمة الصيرفة الدائنة — دينار", amount: sum.iqdControlPayableIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "ذمة الصيرفة المدينة — دولار", amount: sum.usdControlReceivableIqd, unit: "د.ع", note: "قيمة دفترية د.ع" },
        { indicator: "ذمة الصيرفة الدائنة — دولار", amount: sum.usdControlPayableIqd, unit: "د.ع", note: "قيمة دفترية د.ع" },
        { indicator: "إجمالي الإيداعات (دينار)", amount: sum.totalDepositIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "إجمالي الإيداعات (دولار)", amount: sum.totalDepositUsd, unit: "$", note: "$" },
        { indicator: "إجمالي السحب (دينار)", amount: sum.totalWithdrawIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "إجمالي السحب (دولار)", amount: sum.totalWithdrawUsd, unit: "$", note: "$" },
        { indicator: "إجمالي الدولار المشترى", amount: sum.totalUsdBought, unit: "$", note: "$" },
        { indicator: "إجمالي التسديدات", amount: sum.totalSettledIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "إجمالي العمولات", amount: sum.totalFeesIqd, unit: "د.ع", note: "د.ع" },
        { indicator: "صافي فروق الصرف", amount: sum.totalFxDiff, unit: "د.ع", note: "د.ع" },
      ],
    });

    exportSheets(`كشف-حساب-صيرفة-${house.name}`, sheets);
  }, [houseRows, houseId, st.data, sum, from, to]);

  const printFullStatement = useCallback(() => {
    const house = houseRows.find((h) => h.id === houseId);
    if (!house || !st.data || !sum) return;
    if (!reservePrintWindow()) return notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
    const txns = (st.data.transactions ?? []) as TxnRow[];
    const phys = (st.data.physicalUsdByBranch ?? []) as PhysicalUsdRow[];

    const ok = printExchangeStatementDoc({
      houseName: house.name,
      housePhone: house.phone,
      fromDate: from || undefined,
      toDate: to || undefined,
      printedByName: me.data?.name || "المحاسب",
      printRequestedAt: fmtDateTime(new Date()),
      summary: {
        currentBalanceIqd: sum.currentBalanceIqd,
        currentBalanceUsd: sum.currentBalanceUsd,
        currentControlCarryingIqd: sum.currentControlCarryingIqd,
        totalDepositIqd: sum.totalDepositIqd,
        totalWithdrawIqd: sum.totalWithdrawIqd,
        totalDepositUsd: sum.totalDepositUsd,
        totalWithdrawUsd: sum.totalWithdrawUsd,
        totalUsdBought: sum.totalUsdBought,
        totalSettledIqd: sum.totalSettledIqd,
        totalFeesIqd: sum.totalFeesIqd,
        totalFxDiff: sum.totalFxDiff,
      },
      physicalUsdByBranch: phys,
      transactions: txns.map((t) => ({
        createdAt: fmtDT(t.createdAt),
        txnNumber: t.txnNumber,
        type: t.type,
        typeLabel: TYPE_AR[t.type] ?? t.type,
        supplierName: t.supplierName,
        branchName: t.branchName,
        createdByName: t.createdByName,
        iqdAmount: t.iqdAmount,
        usdAmount: t.usdAmount,
        fxDiff: t.fxDiff,
        commissionIqd: t.commissionIqd,
        balanceIqdAfter: t.balanceIqdAfter,
        balanceUsdAfter: t.balanceUsdAfter,
        status: t.status,
        statusLabel: t.status === "ACTIVE" ? "نافذة" : t.status === "REVERSED" ? "معكوسة" : "معلّقة",
        notes: t.notes,
      })),
    });
    if (!ok) {
      releaseReservedPrintWindow();
      notify.err("تعذّر فتح نافذة الطباعة — تأكّد من السماح بالنوافذ المنبثقة.");
    }
  }, [houseRows, houseId, st.data, sum, from, to, me.data?.name]);

  return (
    <div className="space-y-2.5" dir="rtl">
      <PageHeader
        icon={<FileText className="h-5 w-5 text-primary" />}
        title="كشف حساب الصيرفة"
        description="رصيد التعامل مع الصيرفة على مستوى الشركة، وحيازة الدولار الفعلية مفصّلة حسب الفرع."
        actions={
          houseId > 0 && st.data ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={printFullStatement}
              >
                <Printer className="size-3.5" aria-hidden />
                طباعة / PDF الكشف
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={exportStatementExcel}
              >
                <FileSpreadsheet className="size-3.5" aria-hidden />
                تصدير Excel
              </Button>
            </div>
          ) : null
        }
      />

      <Card className="p-2.5">
        <div className="flex flex-wrap items-end gap-2.5">
          <div>
            <label htmlFor="exchange-stmt-house" className="text-xs text-muted-foreground mb-1 block">الصيرفة</label>
            <AppSelect id="exchange-stmt-house" aria-label="الصيرفة" className="h-8 text-xs" value={String(houseId)} onValueChange={(value) => { setHouseId(Number(value)); setRowLimit(500); }}>
              <option value={0}>— اختر —</option>
              {houseRows.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </AppSelect>
          </div>
          <div>
            <label htmlFor="exch-stmt-from" className="text-xs text-muted-foreground mb-1 block">من تاريخ</label>
            <Input id="exch-stmt-from" type="date" value={from} onChange={(e) => { setFrom(e.target.value); setRowLimit(500); }} className="h-8 text-xs" dir="ltr" />
          </div>
          <div>
            <label htmlFor="exch-stmt-to" className="text-xs text-muted-foreground mb-1 block">إلى تاريخ</label>
            <Input id="exch-stmt-to" type="date" value={to} onChange={(e) => { setTo(e.target.value); setRowLimit(500); }} className="h-8 text-xs" dir="ltr" />
          </div>
        </div>
      </Card>

      {houseId > 0 && sum && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <StatCard label="حساب الصيرفة — دينار" value={fmtAr(sum.currentBalanceIqd)} sub="شركة ككل" tone={D(sum.currentBalanceIqd).isNegative() ? "negative" : "positive"} />
            <StatCard label="حساب الصيرفة — دولار" value={fmtAr(sum.currentBalanceUsd)} sub="رصيد دفتري للشركة ككل" tone={D(sum.currentBalanceUsd).isNegative() ? "negative" : "positive"} />
            <StatCard label="الرصيد الدفتري المطابق" value={fmtAr(sum.currentControlCarryingIqd)} sub="د.ع — ليست نقداً فعلياً" tone={D(sum.currentControlCarryingIqd).isNegative() ? "negative" : "positive"} />
            <StatCard label="صافي فروق الصرف" value={fmtAr(sum.totalFxDiff)} sub={`العمولات: ${fmtAr(sum.totalFeesIqd)} د.ع`} tone={D(sum.totalFxDiff).isNegative() ? "negative" : "positive"} />
          </div>
          <details className="rounded-md border bg-card px-3 py-1.5 text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              تفصيل الذمم ومجاميع الإيداع والسحب والدولار المشترى (11 مؤشراً إضافياً)
            </summary>
            <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 pt-2 border-t">
              <StatCard label="ذمة الصيرفة المدينة — دينار" value={fmtAr(sum.iqdControlReceivableIqd)} sub="د.ع" tone="positive" />
              <StatCard label="ذمة الصيرفة الدائنة — دينار" value={fmtAr(sum.iqdControlPayableIqd)} sub="د.ع" tone={D(sum.iqdControlPayableIqd).isZero() ? "default" : "negative"} />
              <StatCard label="ذمة الصيرفة المدينة — دولار" value={fmtAr(sum.usdControlReceivableIqd)} sub="قيمة دفترية د.ع" tone="positive" />
              <StatCard label="ذمة الصيرفة الدائنة — دولار" value={fmtAr(sum.usdControlPayableIqd)} sub="قيمة دفترية د.ع" tone={D(sum.usdControlPayableIqd).isZero() ? "default" : "negative"} />
              <StatCard label="إجمالي الإيداعات (دينار)" value={fmtAr(sum.totalDepositIqd)} sub="د.ع" />
              <StatCard label="إجمالي الإيداعات (دولار)" value={fmtAr(sum.totalDepositUsd)} sub="$" />
              <StatCard label="إجمالي السحب (دينار)" value={fmtAr(sum.totalWithdrawIqd)} sub="د.ع" />
              <StatCard label="إجمالي السحب (دولار)" value={fmtAr(sum.totalWithdrawUsd)} sub="$" />
              <StatCard label="إجمالي الدولار المشترى" value={fmtAr(sum.totalUsdBought)} sub="$" />
              <StatCard label="إجمالي التسديدات" value={fmtAr(sum.totalSettledIqd)} sub="د.ع" />
              <StatCard label="إجمالي العمولات" value={fmtAr(sum.totalFeesIqd)} sub="د.ع" tone="warning" />
            </div>
          </details>
        </div>
      )}

      {houseId > 0 && st.data && (
        <Card className="p-3">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold">النقد الدولاري الفعلي حسب الفرع</h3>
            <p className="text-2xs text-muted-foreground">
              الكمية والقيمة الدفترية أدناه أصل نقدي فعلي في الفرع؛ وهي منفصلة عن رصيد التعامل مع الصيرفة أعلاه.
            </p>
          </div>
          <DataTable<PhysicalUsdRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={50}
            columns={physicalUsdColumns}
            data={st.data.physicalUsdByBranch}
            emptyText="لا توجد حيازة دولار فعلية."
          />
        </Card>
      )}

      <Card className="p-3">
        {st.data?.pagination?.truncated && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-semantic-warning-border bg-semantic-warning-bg px-3 py-2 text-xs text-semantic-warning-fg">
            <span>
              يُعرض أول {st.data.pagination.returnedCount} حركة من أصل {st.data.pagination.totalCount} حركة في الفترة المحدّدة (الإجماليات أعلاه محسوبة لكامل الفترة).
            </span>
            {rowLimit < 2000 ? (
              <Button variant="outline" size="sm" onClick={() => setRowLimit(2000)}>
                عرض حتى 2000 حركة
              </Button>
            ) : (
              <span className="text-2xs">ضيّق نطاق التاريخ لعرض باقي الحركات.</span>
            )}
          </div>
        )}
        <div className="overflow-x-auto">
          <DataTable
            data={(st.data?.transactions ?? []) as TxnRow[]}
            columns={cols}
            operation={operation}
            loading={st.isLoading && houseId > 0}
            error={houseId > 0 ? st.error : undefined}
            onRetry={() => void st.refetch()}
            emptyText={houseId === 0 ? "اختر صيرفة لعرض كشفها." : "لا حركات في النطاق المحدّد."}
            searchable={false}
            pageSize={25}
          />
        </div>
      </Card>
    </div>
  );
}
