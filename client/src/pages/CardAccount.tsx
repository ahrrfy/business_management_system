// حساب البطاقة/البنك — رصيد أموال البطاقة (منفصل عن درج النقد) + حركاته + مطابقة كشف البنك.
// الرصيد مشتقّ من receipts (paymentMethod='CARD') — لا يمسّ الدرج/الخزينة. محصور بالمدير/المحاسب
// (reportViewerProcedure خادمياً). بلا إيموجي — أيقونات lucide فقط.
import { useEffect, useState } from "react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { PageHeader } from "@/components/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtBaghdadDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import { newClientRequestId } from "@/lib/countQueue";
import { fmtAr, formatIqd, D } from "@/lib/money";
import { exportRows } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printDayCloseThermal } from "@/lib/printing/thermalAdminReceipts";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { selectCls } from "@/lib/ui/formStyles";
import {
  CreditCard,
  Landmark,
  ArrowDownCircle,
  ArrowUpCircle,
  Download,
  Printer,
  Receipt,
  ScrollText,
  Scale,
  Smartphone,
  AlertTriangle,
  CheckCircle2,
  RotateCcw,
} from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { ReverseCardBatchDialog, type ReverseCardBatchTarget } from "@/components/treasury/ReverseCardBatchDialog";


const SOURCE_AR: Record<string, string> = {
  SALE: "بيع",
  INVOICE_PAYMENT: "فاتورة/دفعة",
  VOUCHER: "سند",
  WORK_ORDER: "أمر شغل",
  // ش٤: عربون طلبٍ محفوظ (بطاقةً) — قبل التثبيت؛ بعده يصير الإيصال INVOICE_PAYMENT أو يبقى هنا لأوامر الشغل.
  DRAFT_DEPOSIT: "عربون طلب محفوظ",
  PURCHASE: "مشتريات",
  EXPENSE: "مصروف",
  PAYROLL: "رواتب",
  CARD_SETTLEMENT: "تسوية بطاقة",
  TELECOM_SETTLEMENT: "تسوية رصيد اتصال",
  SETTLEMENT: "تسوية",
  RETURN: "مرتجع",
  REFUND: "استرداد",
  DELIVERY_REMITTANCE: "توريد توصيل",
  OPENING_BALANCE: "رصيد افتتاحي",
  REVERSAL: "عكس قيد",
  OTHER: "أخرى",
};

const PAGE = 50;
const todayStr = () => new Date().toISOString().slice(0, 10);

/** صفوفٌ مشتقّة من عقد الخادم فلا تنجرف عنه. */
type MovementRow = RouterOutputs["cardAccount"]["movements"]["rows"][number];
type ReconRow = RouterOutputs["cardAccount"]["reconciliations"][number];

export default function CardAccount() {
  const me = trpc.auth.me.useQuery();
  const canSettleBatch = useOperationPermission("cardAccount.settleBatch").allowed;
  const canCreateRecon = useOperationPermission("cardAccount.createReconciliation").allowed;
  const isAdmin = me.data?.role === "admin" || Boolean(me.data?.isOwner);
  // منتقي الفرع للأدمن فقط: reportViewerProcedure يرفض طلبَ غير-الأدمن أيَّ branchId (حتى للمدير
  // متعدّد الفروع بـbranchId=null) ⇒ لا نعرض خياراً يرفضه الخادم. غير-الأدمن يُثبَّت خادمياً بفرعه
  // (ذو الفرع يطابق فرعه، ومتعدّد الفروع يرى المجموع بلا تقييد فرعٍ بعينه).
  const canPickBranch = isAdmin;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: canPickBranch });

  const [branchId, setBranchId] = useState<number | "">("");
  const effBranch = branchId ? Number(branchId) : undefined;

  // ش٥ — تبويب الحساب: بطاقة/بنك (افتراضيّ) أو رصيد زين. نواة خدمةٍ واحدة معمَّمة بمعامل.
  const [accountKind, setAccountKind] = useState<"CARD" | "TELECOM">("CARD");
  // كل تسميات الأقسام/الطباعة/التصدير تتبع التبويب — «حساب البطاقة» على كشف زين تسميةٌ كاذبة.
  const isTelecom = accountKind === "TELECOM";
  const acctLabel = isTelecom ? "رصيد زين" : "البطاقة/البنك";
  const stmtLabel = isTelecom ? "كشف تسوية وكيل زين" : "كشف البنك";

  const summary = trpc.cardAccount.summary.useQuery({ branchId: effBranch, accountKind });

  // ── الحركات ──
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [direction, setDirection] = useState<"" | "IN" | "OUT">("");
  // بحث نصّي — وظيفة الشاشة الأساسية (مطابقة كشف البنك بحثاً عن حركة بعينها بمرجعها/رقم سندها/طرفها).
  const [q, setQ] = useState("");
  const qDebounced = useDebouncedValue(q.trim(), 300);
  const [sourceType, setSourceType] = useState<"" | "VOUCHER" | "INVOICE_PAYMENT" | "WORK_ORDER" | "DRAFT_DEPOSIT" | "OTHER">("");
  const [page, setPage] = useState(0);
  const movementsInput = {
    branchId: effBranch,
    accountKind,
    from: from || undefined,
    to: to || undefined,
    direction: direction || undefined,
    q: qDebounced || undefined,
    sourceType: sourceType || undefined,
  };
  const movements = trpc.cardAccount.movements.useQuery({
    ...movementsInput,
    limit: PAGE,
    offset: page * PAGE,
  });
  // أي تغيير في فلاتر الحركات يعيد الصفحة الأولى (وإلا offset قديم على مجموعة أصغر = صفحة فارغة).
  const movementsFilterKey = JSON.stringify(movementsInput);
  useEffect(() => { setPage(0); }, [movementsFilterKey]);

  // ── المطابقة ──
  const recons = trpc.cardAccount.reconciliations.useQuery({ branchId: effBranch, accountKind });
  const [asOfDate, setAsOfDate] = useState(todayStr());
  const [statementBalance, setStatementBalance] = useState("");
  const [statementLabel, setStatementLabel] = useState("");
  const [note, setNote] = useState("");
  const [settleGrossAmount, setSettleGrossAmount] = useState("");
  const [settleFeeAmount, setSettleFeeAmount] = useState("0");
  const [settleReferenceNote, setSettleReferenceNote] = useState("");
  const [settleClientRequestId, setSettleClientRequestId] = useState(newClientRequestId);
  const [reverseTarget, setReverseTarget] = useState<ReverseCardBatchTarget | null>(null);
  useEffect(() => {
    setSettleClientRequestId(newClientRequestId());
  }, [effBranch, settleGrossAmount, settleFeeAmount, settleReferenceNote]);
  const utils = trpc.useUtils();
  const settleBatchMut = trpc.cardAccount.settleBatch.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تمت تصفية حساب البطاقة المصرفية (الماستر) إلى الخزينة",
        `المرجع ${res.settlementReference} — الصافي المودَع بالخزينة: ${formatIqd(res.netTreasuryAmount)}`,
      );
      setSettleGrossAmount("");
      setSettleFeeAmount("0");
      setSettleReferenceNote("");
      setSettleClientRequestId(newClientRequestId());
      await Promise.all([
        utils.cardAccount.summary.invalidate(),
        utils.cardAccount.movements.invalidate(),
        utils.treasury.getDashboard.invalidate(),
      ]);
    },
    onError: (e) => notify.errBig(e),
  });
  const createRec = trpc.cardAccount.createReconciliation.useMutation({
    onSuccess: (r) => {
      const diff = D(r.difference);
      notify.ok("سُجِّلت المطابقة", `رصيد النظام ${formatIqd(r.systemBalance)} — الفرق ${formatIqd(r.difference)}${diff.abs().gt(0) ? " (يستدعي المراجعة)" : ""}`);
      utils.cardAccount.reconciliations.invalidate();
      utils.cardAccount.summary.invalidate();
      setStatementBalance("");
      setStatementLabel("");
      setNote("");
    },
    onError: (e) => notify.err(e),
  });
  const deleteRec = trpc.cardAccount.deleteReconciliation.useMutation({
    onSuccess: () => {
      notify.ok("حُذفت المطابقة الخاطئة بنجاح");
      void utils.cardAccount.reconciliations.invalidate();
      void utils.cardAccount.summary.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const needsBranchForRecon = canPickBranch && !effBranch;
  function submitRecon() {
    if (needsBranchForRecon) {
      notify.warn("اختر الفرع أوّلاً لتسجيل المطابقة");
      return;
    }
    if (!statementBalance) {
      notify.warn("أدخل رصيد كشف البنك");
      return;
    }
    createRec.mutate({
      branchId: effBranch,
      accountKind,
      asOfDate,
      statementBalance,
      statementLabel: statementLabel.trim() || undefined,
      note: note.trim() || undefined,
    });
  }

  const mv = movements.data;
  type MvRow = NonNullable<typeof movements.data>["rows"][number];

  // نجمع **كل** صفحات الفلتر الحاليّ (لا الصفحة المعروضة فقط) — للتصدير/الطباعة الماليّين معاً.
  function fetchAllMovements(): Promise<MvRow[]> {
    return fetchAllPaged<MvRow>(
      (offset, limit) =>
        utils.cardAccount.movements
          .fetch({ ...movementsInput, limit, offset })
          .then((res) => ({ rows: res.rows, total: res.count })),
      { pageSize: 500 },
    );
  }

  const [exporting, setExporting] = useState(false);
  async function onExport() {
    if (!mv || mv.count === 0) return;
    setExporting(true);
    try {
      const all = await fetchAllMovements();
      exportRows(all, {
        filename: `حساب-${isTelecom ? "رصيد-زين" : "البطاقة"}-حركات-${from || "الكل"}-${to || todayStr()}`,
        columns: [
          { key: "createdAt", header: "التاريخ", map: (r) => (r.createdAt ? new Date(r.createdAt as string).toISOString().slice(0, 10) : "") },
          { key: "source", header: "النوع", map: (r) => SOURCE_AR[r.source] ?? r.source },
          { key: "partyName", header: "الطرف", map: (r) => r.partyName ?? "" },
          { key: "direction", header: "الاتجاه", map: (r) => (r.direction === "IN" ? "دخل" : "صرف") },
          { key: "amount", header: "المبلغ", map: (r) => Number(r.amount) },
          { key: "runningBalance", header: "الرصيد بعد الحركة", map: (r) => (r.runningBalance != null ? Number(r.runningBalance) : "") },
          { key: "cardLastFour", header: "آخر 4", map: (r) => r.cardLastFour ?? "" },
          { key: "voucherNumber", header: "المرجع", map: (r) => r.voucherNumber ?? r.referenceNumber ?? "" },
        ],
      });
    } catch (e) {
      notify.err(e);
    } finally {
      setExporting(false);
    }
  }

  const [printing, setPrinting] = useState(false);
  async function onPrint() {
    if (!mv || mv.count === 0) return;
    if (!reservePrintWindow()) {
      notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة وأعد المحاولة.");
      return;
    }
    setPrinting(true);
    try {
      const all = await fetchAllMovements();
      const filterLabels = [
        from || to ? `الفترة: ${from || "البداية"} — ${to || "اليوم"}` : null,
        direction ? `الاتجاه: ${direction === "IN" ? "دخل" : "صرف"}` : null,
        sourceType ? `النوع: ${SOURCE_AR[sourceType] ?? sourceType}` : null,
        qDebounced ? `بحث: ${qDebounced}` : null,
      ].filter(Boolean).join(" · ");
      const opened = printReportDoc({
        title: `حساب ${acctLabel} — حركات`,
        notifyOnBlock: false,
        headerExtra: [
          { label: "الفرع", value: mv.branchId != null ? branches.data?.find((b) => b.id === mv.branchId)?.name ?? `فرع #${mv.branchId}` : "كل الفروع" },
          ...(filterLabels ? [{ label: "الفلاتر", value: filterLabels }] : []),
        ],
        orientation: "landscape",
        columns: [
          { key: "date", label: "التاريخ" },
          { key: "source", label: "النوع" },
          { key: "party", label: "الطرف" },
          { key: "ref", label: "المرجع" },
          { key: "direction", label: "الاتجاه" },
          { key: "amount", label: "المبلغ", align: "left" },
          { key: "balance", label: "الرصيد بعد الحركة", align: "left" },
        ],
        rows: all.map((r) => ({
          date: fmtBaghdadDate(r.createdAt as string | Date | null),
          source: `${SOURCE_AR[r.source] ?? "أخرى"}${r.reversed ? " (ملغى)" : ""}`,
          party: r.partyName ?? "—",
          ref: r.voucherNumber ?? r.referenceNumber ?? "—",
          direction: r.direction === "IN" ? "دخل" : "صرف",
          amount: `${r.direction === "IN" ? "" : "−"}${fmtAr(r.amount)}`,
          balance: r.runningBalance != null ? fmtAr(r.runningBalance) : "—",
        })),
        summary: [
          { label: "دخل", value: fmtAr(mv.totalIn) },
          { label: "صرف", value: fmtAr(mv.totalOut) },
          { label: "الصافي", value: fmtAr(mv.net), large: true, bold: true },
        ],
      });
      if (!opened) {
        releaseReservedPrintWindow();
        notify.err("حجب المتصفح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
      }
    } catch (e) {
      releaseReservedPrintWindow();
      notify.err(e);
    } finally {
      setPrinting(false);
    }
  }

  const s = summary.data;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4">
      <PageHeader
        title={accountKind === "TELECOM" ? "حساب رصيد زين" : "حساب البطاقة/البنك"}
        description={
          accountKind === "TELECOM"
            ? "رصيد اتصال زين المتراكم (أكواد كروت الشحن المقبوضة − التسويات) — لا يلمس الدرج، ويُسوّى دورياً."
            : "رصيد أموال البطاقة (مقبوضات البطاقة − مدفوعات المورّدين بالبطاقة) — منفصلٌ عن درج النقد والخزينة."
        }
        icon={accountKind === "TELECOM" ? <Smartphone aria-hidden className="size-5" /> : <CardBrandLogos size="sm" />}
        actions={
          canPickBranch ? (
            <AppSelect
              aria-label="الفرع"
              className="h-9"
              value={String(branchId)}
              onValueChange={(value) => {
                setBranchId(value ? Number(value) : "");
                setPage(0);
              }}
            >
              <option value="">كل الفروع</option>
              {branches.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          ) : undefined
        }
      />

      {/* ── ش٥: تبويب نوع الحساب المشتقّ ── */}
      <div
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="tablist"
        aria-label="نوع الحساب"
        onKeyDown={(e) => {
          const kinds = ["CARD", "TELECOM"] as const;
          const idx = kinds.indexOf(accountKind);
          const nextIdx =
            e.key === "ArrowLeft"
              ? (idx + 1) % kinds.length
              : e.key === "ArrowRight"
                ? (idx - 1 + kinds.length) % kinds.length
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? kinds.length - 1
                    : -1;
          if (nextIdx >= 0) {
            e.preventDefault();
            setAccountKind(kinds[nextIdx]);
            setPage(0);
            const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            btns[nextIdx]?.focus();
          }
        }}
      >
        {([["CARD", "بطاقة/بنك"], ["TELECOM", "رصيد زين"]] as const).map(([v, label]) => (
          <button
            key={v}
            type="button"
            role="tab"
            tabIndex={accountKind === v ? 0 : -1}
            aria-selected={accountKind === v}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            onClick={() => { setAccountKind(v); setPage(0); }}
            className={
              accountKind === v
                ? "inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-4 py-1.5 text-xs font-extrabold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] dark:border-[#2a3850]"
                : "inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-transparent px-4 py-1.5 text-xs font-bold text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]"
            }
          >
            {v === "CARD" && <CardBrandLogos size="xs" />}
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* ── شريط الملخّص المدمج ── */}
      {summary.isLoading ? (
        <LoadingState />
      ) : (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border border-primary/25 bg-muted/20 px-3.5 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <Landmark aria-hidden className="size-3.5 text-primary" />
            <span className="text-muted-foreground">الرصيد الحالي:</span>
            <span className={`font-extrabold tabular-nums ${s && D(s.balance).lt(0) ? "text-[var(--money-negative)]" : "text-foreground"}`}>
              {formatIqd(s?.balance ?? "0")}
            </span>
            {s?.branchId == null && <span className="text-2xs text-muted-foreground">(كل الفروع)</span>}
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <ArrowDownCircle aria-hidden className="size-3.5 text-[var(--money-positive)]" />
            <span className="text-muted-foreground">دخل اليوم:</span>
            <span className="font-extrabold tabular-nums text-[var(--money-positive)]">{fmtAr(s?.todayIn ?? "0")}</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <ArrowUpCircle aria-hidden className="size-3.5 text-[var(--money-negative)]" />
            <span className="text-muted-foreground">صرف اليوم:</span>
            <span className="font-extrabold tabular-nums text-[var(--money-negative)]">{fmtAr(s?.todayOut ?? "0")}</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">إجمالي دخل/صرف {isTelecom ? "رصيد زين" : "البطاقة"}:</span>
            <span className="font-semibold tabular-nums">
              <span className="text-[var(--money-positive)]">{fmtAr(s?.totalIn ?? "0")}</span>
              <span className="mx-1 text-muted-foreground">/</span>
              <span className="text-[var(--money-negative)]">{fmtAr(s?.totalOut ?? "0")}</span>
            </span>
            <span className="text-2xs text-muted-foreground">({fmtAr(String(s?.movementCount ?? 0))} حركة)</span>
          </div>
        </div>
      )}

      {s?.lastReconciliation && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          <Scale aria-hidden className="size-4 text-muted-foreground" />
          <span className="text-muted-foreground">آخر مطابقة ({s.lastReconciliation.asOfDate}):</span>
          <span>النظام {fmtAr(s.lastReconciliation.systemBalance)}</span>
          <span className="text-muted-foreground">مقابل الكشف {fmtAr(s.lastReconciliation.statementBalance)}</span>
          <span className={`font-semibold ${D(s.lastReconciliation.difference).abs().gt(0) ? "text-[var(--sem-warn)]" : "text-[var(--money-positive)]"}`}>
            الفرق {fmtAr(s.lastReconciliation.difference)}
          </span>
        </div>
      )}

      {/* ── تصفية حساب البطاقة المصرفية (الماستر) إلى خزينة الفرع ── */}
      {accountKind === "CARD" && canSettleBatch && (
        <Card className="border-primary/25">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-2 font-semibold">
                  <CreditCard aria-hidden className="size-4 text-primary" />
                  تصفية حساب البطاقة المصرفية (الماستر)
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  سحب دفعة الماستر وإيداع صافيها نقداً في خزينة الفرع مع احتساب عمولة المصرف والخصم التجاري في قيد واحد متوازن.
                </p>
              </div>
              {s && D(s.balance).gt(0) && !needsBranchForRecon && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSettleGrossAmount(D(s.balance).toFixed(2))}
                >
                  تصفية كامل الرصيد المتاح ({formatIqd(s.balance)})
                </Button>
              )}
            </div>

            {needsBranchForRecon && (
              <div className="flex items-center gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]">
                <AlertTriangle aria-hidden className="size-4 shrink-0" />
                اختر فرعاً محدداً من الأعلى لتنفيذ تصفية البطاقة المصرفية وإيداع الصافي في خزينة ذلك الفرع.
              </div>
            )}

            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="settle-gross">المبلغ الإجمالي المسحوب من البطاقة (د.ع) *</Label>
                <MoneyInput
                  id="settle-gross"
                  value={settleGrossAmount}
                  onChange={setSettleGrossAmount}
                  placeholder="0"
                  ariaLabel="المبلغ الإجمالي المسحوب من البطاقة"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settle-fee">عمولة المصرف والخصم التجاري (د.ع)</Label>
                <MoneyInput
                  id="settle-fee"
                  value={settleFeeAmount}
                  onChange={setSettleFeeAmount}
                  placeholder="0"
                  ariaLabel="عمولة المصرف والخصم التجاري"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settle-note">مرجع الإشعار المصرفي / ملاحظة</Label>
                <Input
                  id="settle-note"
                  value={settleReferenceNote}
                  onChange={(e) => setSettleReferenceNote(e.target.value)}
                  placeholder="رقم دفعة جهاز البطاقة أو إشعار المصرف…"
                  maxLength={240}
                />
              </div>
              <div className="flex flex-col justify-end gap-1">
                {settleGrossAmount.trim() !== "" && D(settleGrossAmount).gt(0) && (
                  <div className="text-2xs font-semibold text-muted-foreground">
                    الصافي للخزينة:{" "}
                    <span className="text-foreground tabular-nums">
                      {formatIqd(D(settleGrossAmount).minus(D(settleFeeAmount || "0")).toFixed(2))}
                    </span>
                  </div>
                )}
                <Button
                  className="w-full"
                  disabled={
                    needsBranchForRecon ||
                    settleBatchMut.isPending ||
                    !settleGrossAmount.trim() ||
                    D(settleGrossAmount).lte(0) ||
                    D(settleFeeAmount || "0").lt(0) ||
                    D(settleGrossAmount).minus(D(settleFeeAmount || "0")).lte(0)
                  }
                  onClick={() =>
                    settleBatchMut.mutate({
                      branchId: effBranch,
                      grossAmount: D(settleGrossAmount).toFixed(2),
                      feeAmount: D(settleFeeAmount || "0").toFixed(2),
                      referenceNote: settleReferenceNote.trim() || undefined,
                      clientRequestId: settleClientRequestId,
                    })
                  }
                >
                  <Landmark aria-hidden className="size-4" />
                  {settleBatchMut.isPending ? "جارٍ التصفية…" : "اعتماد التصفية وإيداع الخزينة"}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── الحركات ── */}
      <Card>
        <CardContent className="p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 font-semibold">
              <ScrollText aria-hidden className="size-4" />
              حركات حساب {acctLabel}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <UnifiedSearchInput
                barcode={false}
                debounceMs={0}
                aria-label="بحث بالمرجع أو رقم السند أو اسم الطرف"
                placeholder="بحث بالمرجع/السند/الطرف…"
                className="h-9"
                wrapperClassName="w-48"
                value={q}
                onChange={setQ}
              />
              <Input
                type="date"
                aria-label="من تاريخ"
                className="h-9 w-auto"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setPage(0);
                }}
              />
              <Input
                type="date"
                aria-label="إلى تاريخ"
                className="h-9 w-auto"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  setPage(0);
                }}
              />
              <AppSelect
                aria-label="الاتجاه"
                className="h-9"
                value={direction}
                onValueChange={(value) => {
                  setDirection(value as "" | "IN" | "OUT");
                  setPage(0);
                }}
              >
                <option value="">الكل</option>
                <option value="IN">دخل</option>
                <option value="OUT">صرف</option>
              </AppSelect>
              <AppSelect
                aria-label="نوع الحركة"
                className="h-9 w-40"
                value={sourceType}
                onValueChange={(v) => { setSourceType(v as typeof sourceType); setPage(0); }}
                placeholder="كل الأنواع"
              >
                <option value="">كل الأنواع</option>
                <option value="VOUCHER">سند</option>
                <option value="INVOICE_PAYMENT">فاتورة/دفعة</option>
                <option value="WORK_ORDER">أمر شغل</option>
                <option value="DRAFT_DEPOSIT">عربون طلب محفوظ</option>
                <option value="OTHER">أخرى</option>
              </AppSelect>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (!mv) return;
                  const bLabel =
                    mv.branchId != null
                      ? (branches.data?.find((b) => b.id === mv.branchId)?.name ?? String(mv.branchId))
                      : "كل الفروع";
                  void printDayCloseThermal({
                    title: `ملخص حساب ${acctLabel}`,
                    periodLabel: from || to ? `${from || "البداية"} ← ${to || "اليوم"}` : "كل الفترات",
                    branchLabel: bLabel,
                    totalIn: mv.totalIn,
                    totalOut: mv.totalOut,
                    net: mv.net,
                    closingBalance: s?.balance ?? null,
                    extraTotals: [{ label: "عدد الحركات", value: String(mv.count) }],
                    printedBy: me.data?.name ?? null,
                  });
                }}
                disabled={!mv || mv.count === 0}
              >
                <Receipt aria-hidden className="size-4" />
                حراري 80مم
              </Button>
              <Button variant="outline" size="sm" onClick={() => void onPrint()} disabled={printing || !mv || mv.count === 0}>
                <Printer aria-hidden className="size-4" />
                {printing ? "جارٍ التحضير…" : "طباعة A4"}
              </Button>
              <Button variant="outline" size="sm" onClick={onExport} disabled={exporting || !mv || mv.count === 0}>
                <Download aria-hidden className="size-4" />
                {exporting ? ACTION_LABELS.exporting : "تصدير"}
              </Button>
            </div>
          </div>

          {mv && (
            <div className="mb-2 flex flex-wrap gap-4 text-sm text-muted-foreground">
              <span>دخل: <span className="font-medium text-[var(--money-positive)]">{fmtAr(mv.totalIn)}</span></span>
              <span>صرف: <span className="font-medium text-[var(--money-negative)]">{fmtAr(mv.totalOut)}</span></span>
              <span>الصافي: <span className="font-medium">{fmtAr(mv.net)}</span></span>
              <span>{fmtAr(String(mv.count))} حركة</span>
            </div>
          )}

          <DataTable<MovementRow>
            data={mv?.rows ?? []}
            loading={movements.isLoading}
            errorState={{ isError: movements.isError, message: movements.error?.message, onRetry: () => void movements.refetch() }}
            /* البحث والفلاتر في شريط الأدوات أعلاه (يغذّيان الاستعلام) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={q.trim() !== "" || !!from || !!to || direction !== "" || sourceType !== ""}
            bounded={false}
            /* الترقيم خادميّ (limit/offset) والإجمالي حقيقيّ من استعلام المجاميع ⇒ شريطٌ واحد بدل شريطٍ يدويّ تحته. */
            serverPagination={{
              page,
              onPageChange: setPage,
              pageSize: PAGE,
              total: mv?.count,
              isFetching: movements.isFetching,
            }}
            getRowClassName={(r) => (r.reversed ? "opacity-50" : undefined)}
            emptyText={isTelecom ? "لا حركات رصيد زين في النطاق المحدَّد" : "لا حركات بطاقة في النطاق المحدَّد"}
            columns={[
              {
                id: "createdAt",
                header: "التاريخ",
                accessorFn: (r) => (r.createdAt ? new Date(r.createdAt as string).toISOString().slice(0, 10) : "—"),
                meta: { kind: "date" },
                cell: ({ row }) => (row.original.createdAt ? new Date(row.original.createdAt as string).toISOString().slice(0, 10) : "—"),
              },
              {
                id: "source",
                header: "النوع",
                // التسمية المعروضة لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
                accessorFn: (r) => `${SOURCE_AR[r.source] ?? r.source}${r.reversed ? " (ملغى)" : ""}`,
                cell: ({ row }) => (
                  <>
                    {SOURCE_AR[row.original.source] ?? row.original.source}
                    {row.original.reversed && <span className="ms-1 text-xs text-muted-foreground">(ملغى)</span>}
                  </>
                ),
              },
              {
                id: "party",
                header: "الطرف",
                accessorFn: (r) => r.partyName ?? "—",
                cell: ({ row }) => row.original.partyName ?? <span className="text-muted-foreground">—</span>,
              },
              {
                id: "reference",
                header: "المرجع",
                accessorFn: (r) => `${r.voucherNumber ?? r.referenceNumber ?? ""}${r.cardLastFour ? ` •${r.cardLastFour}` : ""}`,
                cell: ({ row }) => (
                  <span className="text-xs text-muted-foreground">
                    {row.original.voucherNumber ?? row.original.referenceNumber ?? ""}
                    {row.original.cardLastFour && <span className="ms-1">•{row.original.cardLastFour}</span>}
                  </span>
                ),
              },
              {
                id: "direction",
                header: "الاتجاه",
                accessorFn: (r) => (r.direction === "IN" ? "دخل" : "صرف"),
                meta: { align: "center" },
                cell: ({ row }) =>
                  row.original.direction === "IN" ? (
                    <span className="inline-flex items-center gap-1 text-[var(--money-positive)]">
                      <ArrowDownCircle aria-hidden className="size-3.5" />دخل
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[var(--money-negative)]">
                      <ArrowUpCircle aria-hidden className="size-3.5" />صرف
                    </span>
                  ),
              },
              {
                id: "amount",
                header: "المبلغ",
                accessorFn: (r) => `${r.direction === "IN" ? "" : "−"}${fmtAr(r.amount)}`,
                meta: { kind: "money" },
                cell: ({ row }) => (
                  <span className={`font-medium ${row.original.direction === "IN" ? "text-[var(--money-positive)]" : "text-[var(--money-negative)]"}`}>
                    {row.original.direction === "IN" ? "" : "−"}
                    {fmtAr(row.original.amount)}
                  </span>
                ),
              },
              {
                id: "runningBalance",
                header: s?.branchId == null ? "الرصيد بعد الحركة (إجمالي الفروع)" : "الرصيد بعد الحركة",
                accessorFn: (r) => (r.runningBalance != null ? fmtAr(r.runningBalance) : "—"),
                meta: { kind: "money" },
                cell: ({ row }) => (row.original.runningBalance != null ? fmtAr(row.original.runningBalance) : "—"),
              },
              ...(accountKind === "CARD" && canSettleBatch
                ? ([
                    {
                      id: "actions",
                      header: "إجراء",
                      enableSorting: false,
                      meta: { kind: "actions" },
                      cell: ({ row }) => {
                        const r = row.original;
                        const ref = r.referenceNumber ?? "";
                        const isReversibleBatch =
                          !r.reversed &&
                          r.direction === "OUT" &&
                          /^CBS-\d+-\d{8}-\d+$/.test(ref);
                        if (!isReversibleBatch) {
                          return <span className="text-xs text-muted-foreground">—</span>;
                        }
                        return (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive gap-1"
                            onClick={() =>
                              setReverseTarget({
                                settlementReference: ref,
                                amount: String(r.amount),
                              })
                            }
                          >
                            <RotateCcw aria-hidden className="size-3.5" />
                            عكس التصفية
                          </Button>
                        );
                      },
                    },
                  ] as ColumnDef<MovementRow, unknown>[])
                : []),
            ]}
          />
        </CardContent>
      </Card>

      {/* ── المطابقة ── */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-3 flex items-center gap-2 font-semibold">
            <Scale aria-hidden className="size-4" />
            مطابقة {stmtLabel}
          </h2>
          <p className="mb-3 text-sm text-muted-foreground">
            يحسب النظام الرصيد المتوقَّع لحركات {acctLabel} حتى التاريخ المحدَّد، وتُدخِل رصيد {stmtLabel} الفعليّ ⇒ الفرق يكشف
            الصفقات غير المُسوَّاة أو الرسوم أو الأخطاء. سجلٌّ تدقيقيٌّ لا يمسّ أيّ رصيد.
          </p>

          {canCreateRecon && (
            <>
              {needsBranchForRecon && (
                <div className="mb-3 flex items-center gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-sm text-[var(--sem-warn)]">
                  <AlertTriangle aria-hidden className="size-4" />
                  اختر فرعاً محدَّداً (من الأعلى) لتسجيل مطابقة.
                </div>
              )}

              <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1.5">
                  <Label htmlFor="rec-date">حتى تاريخ</Label>
                  <Input id="rec-date" type="date" value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} max={todayStr()} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="rec-bal">رصيد {stmtLabel}</Label>
                  <MoneyInput id="rec-bal" value={statementBalance} onChange={setStatementBalance} placeholder="0" ariaLabel={`رصيد ${stmtLabel}`} allowNegative />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="rec-label">وصف الكشف (اختياري)</Label>
                  <Input id="rec-label" value={statementLabel} onChange={(e) => setStatementLabel(e.target.value)} placeholder="كشف حزيران 2026" maxLength={120} />
                </div>
                <div className="flex items-end">
                  <Button className="w-full" onClick={submitRecon} disabled={createRec.isPending || needsBranchForRecon}>
                    <CheckCircle2 aria-hidden className="size-4" />
                    {createRec.isPending ? "جارٍ التسجيل…" : "سجِّل المطابقة"}
                  </Button>
                </div>
              </div>
              <div className="mt-3">
                <Label htmlFor="rec-note">ملاحظة (اختياري)</Label>
                <Textarea id="rec-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000} placeholder="سبب الفرق إن وُجد…" />
              </div>
            </>
          )}

          {/* سجلّ المطابقات */}
          <div className="mt-5">
            {/* سجلٌّ مُضمَّن داخل بطاقة المطابقة ⇒ بلا شريط حالةٍ ولا منتقي أعمدة (ضجيجٌ هنا). */}
            <DataTable<ReconRow>
              embedded
              searchable={false}
              bounded={false}
              pageSize={50}
              data={recons.data ?? []}
              loading={recons.isLoading}
              errorState={{ isError: recons.isError, message: recons.error?.message, onRetry: () => void recons.refetch() }}
              emptyText="لا سجلّات مطابقة بعد"
              columns={[
                {
                  id: "asOfDate",
                  header: "حتى تاريخ",
                  accessorFn: (r) => r.asOfDate,
                  meta: { kind: "date" },
                  cell: ({ row }) => row.original.asOfDate,
                },
                // عمود الفرع يظهر فقط في العرض العابر للفروع — كما كان بالضبط.
                ...(s?.branchId == null
                  ? ([
                      {
                        id: "branch",
                        header: "الفرع",
                        accessorFn: (r) => r.branchName ?? String(r.branchId),
                        cell: ({ row }) => row.original.branchName ?? row.original.branchId,
                      },
                    ] as ColumnDef<ReconRow, unknown>[])
                  : []),
                {
                  id: "statementLabel",
                  header: "الوصف",
                  accessorFn: (r) => r.statementLabel ?? "—",
                  meta: { width: "wide", wrap: true },
                  cell: ({ row }) => (
                    <>
                      {row.original.statementLabel ?? <span className="text-muted-foreground">—</span>}
                      {row.original.note && <div className="text-xs text-muted-foreground">{row.original.note}</div>}
                    </>
                  ),
                },
                {
                  id: "systemBalance",
                  header: "رصيد النظام",
                  accessorFn: (r) => fmtAr(r.systemBalance),
                  meta: { kind: "money" },
                  cell: ({ row }) => fmtAr(row.original.systemBalance),
                },
                {
                  id: "statementBalance",
                  header: "كشف البنك",
                  accessorFn: (r) => fmtAr(r.statementBalance),
                  meta: { kind: "money" },
                  cell: ({ row }) => fmtAr(row.original.statementBalance),
                },
                {
                  id: "difference",
                  header: "الفرق",
                  accessorFn: (r) => fmtAr(r.difference),
                  meta: { kind: "money" },
                  cell: ({ row }) => (
                    <span className={`font-semibold ${D(row.original.difference).abs().gt(0) ? "text-[var(--sem-warn)]" : "text-[var(--money-positive)]"}`}>
                      {fmtAr(row.original.difference)}
                    </span>
                  ),
                },
                {
                  id: "createdBy",
                  header: "بواسطة",
                  accessorFn: (r) => r.createdByName ?? "—",
                  meta: { width: "actor" },
                  cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.createdByName ?? "—"}</span>,
                },
                ...(canCreateRecon
                  ? ([
                      {
                        id: "recActions",
                        header: "إجراء",
                        enableSorting: false,
                        cell: ({ row }) => (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 text-xs text-destructive"
                            disabled={deleteRec.isPending}
                            onClick={() =>
                              deleteRec.mutate({
                                id: Number(row.original.id),
                                reason: `حذف مطابقة ${row.original.asOfDate} لإعادة الإدخال الصحيح`,
                              })
                            }
                          >
                            حذف
                          </Button>
                        ),
                      },
                    ] as ColumnDef<ReconRow, unknown>[])
                  : []),
              ]}
            />
          </div>
        </CardContent>
      </Card>
      <ReverseCardBatchDialog
        target={reverseTarget}
        onClose={() => setReverseTarget(null)}
        onReversed={async () => {
          await Promise.all([
            utils.cardAccount.summary.invalidate(),
            utils.cardAccount.movements.invalidate(),
            utils.treasury.getDashboard.invalidate(),
          ]);
        }}
      />
    </div>
  );
}
