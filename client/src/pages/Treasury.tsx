import { BranchBalanceCard } from "@/components/treasury/BranchBalanceCard";
import { OpenShiftsPanel } from "@/components/treasury/OpenShiftsPanel";
import { TreasuryKpiCard } from "@/components/treasury/TreasuryKpiCard";
import { DeliveryCustodyCard } from "@/components/treasury/DeliveryCustodyCard";
import { PendingHandoversSection, CustodyQueryNotice } from "@/components/treasury/PendingHandoversSection";
import { CancelPendingCashDropButton } from "@/components/treasury/CancelPendingCashDropButton";
import { FundTreasuryDialog } from "@/components/treasury/FundTreasuryDialog";
import { CardTerminalReconciliationBanner } from "@/components/treasury/CardTerminalReconciliationBanner";
import { FinancialCellProvenanceHover, FinancialSourceBadge } from "@/components/financial";
import type { FinancialCellProvenancePayload } from "@shared/financialProvenance";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  ScopedBranchSelect,
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "@/components/form/ScopedBranchSelect";
import { moduleAccessAllowed } from "@shared/permissions";
import {
  TREASURY_MOVEMENT_WARNING_LABELS,
  TREASURY_PERIOD_LABELS,
} from "@shared/terms";
import { treasuryOperationAllowed } from "@/lib/treasuryOperationAccess";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PageHeader } from "@/components/PageHeader";
import { CashCounter } from "@/components/CashCounter";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DataTable } from "@/components/data-table/DataTable";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { D, fmtAr, sum } from "@/lib/money";
import { notify } from "@/lib/notify";
import { newClientRequestId } from "@/lib/countQueue";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { exportRows } from "@/lib/export";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { type ColumnDef } from "@tanstack/react-table";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  AlertTriangle,
  Building2,
  CheckCircle2,
  Clock3,
  CreditCard,
  Layers,
  Loader2,
  Receipt as ReceiptIcon,
  RefreshCcw,
  Send,
  Vault,
  Wallet,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";

const BranchComparisonChart = lazy(() =>
  import("@/components/treasury/BranchComparisonChart").then((m) => ({
    default: m.BranchComparisonChart,
  })),
);
const CashFlowChart = lazy(() =>
  import("@/components/treasury/CashFlowChart").then((m) => ({
    default: m.CashFlowChart,
  })),
);
const PaymentMethodDonut = lazy(() =>
  import("@/components/treasury/PaymentMethodDonut").then((m) => ({
    default: m.PaymentMethodDonut,
  })),
);

type Period = "today" | "yesterday" | "week" | "month";
type PendingHandover = RouterOutputs["treasury"]["pendingHandoverReceipts"][number];

const PERIOD_AR: Record<Period, string> = TREASURY_PERIOD_LABELS;

const selectCls =
  "h-8 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const fmtDT = (d: string | number | Date | null | undefined) => fmtDateTime(d);

const fmtRelativeShort = (iso: string) => {
  const then = new Date(iso).getTime();
  const diff = Math.max(0, Date.now() - then);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "للتوّ";
  if (m < 60) return `منذ ${m.toLocaleString("ar-IQ-u-nu-latn")} د`;
  const h = Math.floor(m / 60);
  if (h < 24) return `منذ ${h.toLocaleString("ar-IQ-u-nu-latn")} س`;
  return fmtDT(iso);
};

interface MovementRow {
  id: string;
  rawId: number;
  source: "RECEIPT" | "EXPENSE";
  direction: "IN" | "OUT";
  amount: string;
  paymentMethod: string;
  paymentMethodLabel: string;
  cashBucket: "DRAWER" | "TREASURY" | null;
  branchId: number | null;
  branchName: string | null;
  description: string | null;
  voucherNumber: string | null;
  status: string | null;
  approvalStatus: string | null;
  approvedAt: string | null;
  shiftId: number | null;
  shiftOwnerId: number | null;
  shiftOwnerName: string | null;
  createdBy: number | null;
  createdByName: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  approvedBy: number | null;
  approvedByName: string | null;
  referenceNumber: string | null;
  invoiceId: number | null;
  invoiceNumber?: string | null;
  workOrderId: number | null;
  workOrderNumber?: string | null;
  reservationId: number | null;
  expenseId: number | null;
  expensePayee: string | null;
  expenseCategory: string | null;
  costCenter: string | null;
  ledgerEntryId: number | null;
  documentDate: string | null;
  integrityWarnings: string[];
  createdAt: string;
  provenance?: FinancialCellProvenancePayload;
}

const MOVEMENT_WARNING_LABEL: Record<string, string> = TREASURY_MOVEMENT_WARNING_LABELS;

const MOV_PAGE = 20;

function periodYmdRange(period: Period, now = new Date()): { from: string; to: string } {
  const utcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toYmd = (d: Date) => d.toISOString().slice(0, 10);
  if (period === "today") {
    const today = toYmd(utcDay);
    return { from: today, to: today };
  }
  if (period === "yesterday") {
    const y = new Date(utcDay);
    y.setUTCDate(utcDay.getUTCDate() - 1);
    const ymd = toYmd(y);
    return { from: ymd, to: ymd };
  }
  if (period === "week") {
    const f = new Date(utcDay);
    f.setUTCDate(utcDay.getUTCDate() - 6);
    return { from: toYmd(f), to: toYmd(utcDay) };
  }
  const mStart = new Date(Date.UTC(utcDay.getUTCFullYear(), utcDay.getUTCMonth(), 1));
  return { from: toYmd(mStart), to: toYmd(utcDay) };
}

export default function Treasury({ operationalOnly = false }: { operationalOnly?: boolean } = {}) {
  const [branchId, setBranchId] = useState<number | "">("");
  const [period, setPeriod] = useState<Period>("today");
  // فلتر مدى تاريخ + ترقيم لجدول «آخر الحركات النقدية» — كان مثبَّتاً على آخر ٢٠ حركة صامتاً
  // بلا تصفّح لما قبلها ولا حصر بفترة.
  const [movFrom, setMovFrom] = useState("");
  const [movTo, setMovTo] = useState("");
  const [movPage, setMovPage] = useState(0);
  const [movExporting, setMovExporting] = useState(false);
  // العهدة الوسيطة (imprest، ٢٨/٧/٢٦): تمويل الخزينة (رأس مال) — يُموّل عهد الورديات.
  const [fundOpen, setFundOpen] = useState(false);

  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const scopedBranchArg = resolveScopedBranchFilter(me.data, branchId);
  const meReady = me.data != null;
  const dashboard = trpc.treasury.getDashboard.useQuery(
    { branchId: scopedBranchArg },
    { refetchInterval: false, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getDashboard", true) },
  );
  const trends = trpc.treasury.getKpiTrends.useQuery(
    { branchId: scopedBranchArg },
    { staleTime: 60_000, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getKpiTrends", true) },
  );
  const cashFlow = trpc.treasury.getCashFlowSeries.useQuery(
    { days: 30, branchId: scopedBranchArg },
    { staleTime: 5 * 60_000, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getCashFlowSeries", true) },
  );
  const breakdown = trpc.treasury.getPaymentMethodBreakdown.useQuery(
    { period, branchId: scopedBranchArg },
    { staleTime: 5 * 60_000, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getPaymentMethodBreakdown", true) },
  );
  const movements = trpc.treasury.getRecentMovements.useQuery(
    {
      limit: MOV_PAGE,
      offset: movPage * MOV_PAGE,
      branchId: scopedBranchArg,
      from: movFrom || undefined,
      to: movTo || undefined,
    },
    { refetchInterval: false, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getRecentMovements", true) },
  );
  // أي تغيير في فلاتر جدول الحركات يعيدنا للصفحة الأولى (وإلا بقي offset قديماً على مجموعة أصغر).
  useEffect(() => {
    setMovPage(0);
  }, [scopedBranchArg, movFrom, movTo]);
  const openShifts = trpc.treasury.getOpenShifts.useQuery(
    { branchId: scopedBranchArg },
    { refetchInterval: false, enabled: meReady && !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getOpenShifts", true) },
  );
  const pendingHandovers = trpc.treasury.pendingHandoverReceipts.useQuery(
    undefined,
    { refetchInterval: false, enabled: treasuryOperationAllowed(me.data, "treasury.pendingHandoverReceipts", true) },
  );
  const [acceptTarget, setAcceptTarget] = useState<PendingHandover | null>(null);
  const [acceptBreakdown, setAcceptBreakdown] = useState<Record<number, number>>({});
  const [acceptCounted, setAcceptCounted] = useState("0.00");
  const [acceptRequestId, setAcceptRequestId] = useState("");
  const acceptHandover = trpc.treasury.acceptHandoverReceipt.useMutation({
    onSuccess: (result) => {
      if (result.accepted) {
        notify.ok(
          result.idempotent ? "العهدة مقبولة مسبقاً" : "تم قبول عهدة النقد",
          `السند ${result.referenceNumber} — ${fmtAr(result.countedCash)} د.ع`,
        );
        setAcceptTarget(null);
      } else {
        notify.warn(
          `فرق عهدة ${fmtAr(result.variance)} د.ع`,
          "حُفظ العد وبقيت العهدة معلّقة. أعد إسنادها إلى مستلم مستقل لإعادة العد؛ لم يدخل أي مبلغ إلى الخزينة.",
        );
        setAcceptTarget(null);
      }
      void utils.treasury.pendingHandoverReceipts.invalidate();
      void utils.treasury.getDashboard.invalidate();
      void utils.treasury.getKpiTrends.invalidate();
      void utils.treasury.getCashFlowSeries.invalidate();
      void utils.treasury.getPaymentMethodBreakdown.invalidate();
      void utils.treasury.getRecentMovements.invalidate();
    },
    onError: (error) => notify.err(error),
  });

  // A disabled query retains cached data; display authority must be checked on every render.
  const dashboardData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getDashboard", true) ? dashboard.data : undefined;
  const trendsData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getKpiTrends", true) ? trends.data : undefined;
  const cashFlowData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getCashFlowSeries", true) ? cashFlow.data : undefined;
  const breakdownData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getPaymentMethodBreakdown", true) ? breakdown.data : undefined;
  const movementsData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getRecentMovements", true) ? movements.data : undefined;
  const openShiftsData = !operationalOnly && treasuryOperationAllowed(me.data, "treasury.getOpenShifts", true) ? openShifts.data : undefined;
  const pendingHandoversData = treasuryOperationAllowed(me.data, "treasury.pendingHandoverReceipts", true) ? pendingHandovers.data : undefined;

  const userRole = me.data?.role ?? "";
  const isAdmin = userRole === "admin";
  const isManager = userRole === "manager";

  // المسار أ (ورقة الإصلاحات ١٦/٨): طابور العهد المعلّقة **كلّها** — لا المسندة للمستخدم وحده.
  // بدونه يبقى نقدُ مستلمٍ غائب خارج رصيد الخزينة بلا أن يراه أحد (٥٠٬٠٠٠ د.ع ظلّت أربعة أيام).
  // بوّابة الشاشة تُطابق بوّابة الخادم (خريطة الصلاحيات: treasury=FULL) لا دوراً خاماً —
  // وإلّا صار المنح الصريح معلَناً في جرد الصلاحيات وغير قابلٍ للاستعمال فعلياً.
  const legacyGovernHandovers = moduleAccessAllowed(
    userRole,
    (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)
      ?.permissionsOverride ?? null,
    "treasury",
    "FULL",
    ["manager", "accountant"],
  );
  const canGovernHandovers = treasuryOperationAllowed(me.data, "treasury.pendingHandoverQueue", legacyGovernHandovers);
  const canReassignHandovers = treasuryOperationAllowed(me.data, "treasury.reassignHandoverReceipt", legacyGovernHandovers);
  const canAcceptHandover = treasuryOperationAllowed(me.data, "treasury.acceptHandoverReceipt", true);
  const pendingQueue = trpc.treasury.pendingHandoverQueue.useQuery(undefined, {
    enabled: canGovernHandovers,
    refetchInterval: false,
  });
  const reassignHandover = trpc.treasury.reassignHandoverReceipt.useMutation({
    onSuccess: (result) => {
      notify.ok(
        "أُعيد إسناد العهدة",
        `السند ${result.referenceNumber} أُسند إلى المستلم الجديد دون كشف المبلغ قبل العد.`,
      );
      void utils.treasury.pendingHandoverQueue.invalidate();
      void utils.treasury.pendingHandoverReceipts.invalidate();
    },
    onError: (error) => notify.err(error),
  });
  const handoverRecipients = trpc.shifts.handoverRecipients.useQuery(undefined, {
    enabled: canGovernHandovers && canReassignHandovers && treasuryOperationAllowed(me.data, "shifts.handoverRecipients", true) && (pendingQueue.data?.length ?? 0) > 0,
  });
  const canChooseBranch = canUserCrossBranches(me.data);
  const overrideMap =
    (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)
      ?.permissionsOverride ?? null;
  const canCreateVoucher = treasuryOperationAllowed(
    me.data,
    "vouchers.create",
    Boolean(me.data?.isOwner) || moduleAccessAllowed(userRole, overrideMap, "treasury", "FULL", ["manager", "accountant"]),
  );
  const canCreateExpense = treasuryOperationAllowed(
    me.data,
    "expenses.create",
    Boolean(me.data?.isOwner) || moduleAccessAllowed(userRole, overrideMap, "expenses", "FULL", ["manager", "accountant"]),
  );
  const canAccessTransfers = treasuryOperationAllowed(me.data, "cashTransfers.list", isAdmin || moduleAccessAllowed(userRole, (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)?.permissionsOverride ?? null, "treasury", "READ", ["manager", "accountant"]));
  const canViewTreasurySummary =
    meReady &&
    !operationalOnly &&
    treasuryOperationAllowed(
      me.data,
      "reports.treasurySummary",
      isAdmin ||
        Boolean(me.data?.isOwner) ||
        moduleAccessAllowed(userRole, overrideMap, "reports", "READ", ["manager", "accountant", "auditor"]),
    );
  const summaryPeriod = useMemo(() => periodYmdRange(period), [period]);
  const treasurySummaryQ = trpc.reports?.treasurySummary?.useQuery?.(
    {
      from: summaryPeriod.from,
      to: summaryPeriod.to,
      branchId: scopedBranchArg,
    },
    { staleTime: 60_000, enabled: canViewTreasurySummary },
  ) ?? { data: undefined };
  const cardRecon = canViewTreasurySummary ? treasurySummaryQ.data?.cardReconciliation : undefined;
  const hideTreasury = dashboardData?.hideTreasury ?? false;

  const refreshAll = () => {
    void utils.treasury.getDashboard.invalidate();
    void utils.treasury.getKpiTrends.invalidate();
    void utils.treasury.getCashFlowSeries.invalidate();
    void utils.treasury.getPaymentMethodBreakdown.invalidate();
    void utils.treasury.getRecentMovements.invalidate();
    void utils.treasury.getOpenShifts.invalidate();
    void utils.treasury.pendingHandoverReceipts.invalidate();
    void utils.reports?.treasurySummary?.invalidate?.();
  };

  const movementCols: ColumnDef<MovementRow>[] = useMemo(
    () => [
      {
        header: "المستند والروابط",
        accessorKey: "id",
        cell: ({ row }) => (
          <div className="min-w-32 space-y-0.5 text-[11px]" dir="rtl">
            <div className="font-mono font-semibold">
              {row.original.source === "RECEIPT" ? "إيصال #" : "مصروف #"}
              {row.original.rawId}
            </div>
            {row.original.voucherNumber && (
              <div className="font-mono" dir="ltr">{row.original.voucherNumber}</div>
            )}
            <div className="flex flex-wrap gap-x-2 text-muted-foreground">
              {row.original.expenseId && (
                <span>مصروف #{row.original.expenseId}</span>
              )}
              {(row.original.invoiceNumber || row.original.invoiceId) && (
                <span dir="ltr">
                  {row.original.invoiceNumber
                    ? row.original.invoiceNumber.startsWith("INV-")
                      ? row.original.invoiceNumber
                      : `INV-${row.original.invoiceNumber}`
                    : `INV#${row.original.invoiceId}`}
                </span>
              )}
              {(row.original.workOrderNumber || row.original.workOrderId) && (
                <span dir="ltr">
                  {row.original.workOrderNumber
                    ? row.original.workOrderNumber.startsWith("WO-")
                      ? row.original.workOrderNumber
                      : `WO-${row.original.workOrderNumber}`
                    : `WO#${row.original.workOrderId}`}
                </span>
              )}
              {row.original.reservationId && (
                <span dir="ltr">RSV#{row.original.reservationId}</span>
              )}
              {row.original.ledgerEntryId && (
                <span>قيد #{row.original.ledgerEntryId}</span>
              )}
            </div>
            {row.original.referenceNumber && (
              <div
                className="max-w-44 truncate text-muted-foreground"
                title={row.original.referenceNumber}
                dir="rtl"
              >
                {(row.original.paymentMethod === "CARD" ||
                  row.original.paymentMethod === "TRANSFER" ||
                  row.original.paymentMethod === "WALLET" ||
                  row.original.paymentMethod === "CHECK") &&
                !/^(CD|TF|CH|DLV-FEE|CANCEL)-/i.test(
                  row.original.referenceNumber.trim(),
                )
                  ? `مرجع بنكي / بطاقة: ${row.original.referenceNumber}`
                  : `مرجع: ${row.original.referenceNumber}`}
              </div>
            )}
          </div>
        ),
      },
      {
        header: "الاتجاه والمبلغ",
        accessorKey: "amount",
        cell: ({ row }) => (
          <div className="space-y-1">
            <span
              className={
                row.original.direction === "IN"
                  ? "inline-flex items-center gap-1 text-money-positive"
                  : "inline-flex items-center gap-1 text-money-negative"
              }
            >
              {row.original.direction === "IN" ? (
                <ArrowDownLeft className="h-3.5 w-3.5" />
              ) : (
                <ArrowUpRight className="h-3.5 w-3.5" />
              )}
              {row.original.direction === "IN" ? "وارد" : "صادر"}
            </span>
            <FinancialCellProvenanceHover data={row.original.provenance}>
              <div className="tabular-nums font-bold hover:underline cursor-pointer text-end block w-full" dir="ltr">
                {fmtAr(row.original.amount)}
              </div>
            </FinancialCellProvenanceHover>
          </div>
        ),
      },
      {
        header: "البيان والمستفيد",
        accessorKey: "description",
        cell: ({ row }) => (
          <div className="max-w-64 space-y-1 text-xs">
            <p
              className={
                row.original.description
                  ? "line-clamp-2"
                  : "font-medium text-destructive"
              }
            >
              {row.original.description || "لا يوجد شرح للعملية"}
            </p>
            <p className="text-muted-foreground">
              الطرف: {row.original.partyName || row.original.expensePayee || "—"}
            </p>
            {(row.original.expenseCategory || row.original.costCenter) && (
              <p className="text-[11px] text-muted-foreground">
                {[row.original.expenseCategory, row.original.costCenter]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
        ),
      },
      {
        header: "المصدر / الوردية",
        accessorKey: "cashBucket",
        cell: ({ row }) => (
          <div className="min-w-40 space-y-1.5 text-xs">
            <FinancialSourceBadge
              compact
              source={row.original.cashBucket ?? row.original.paymentMethod}
              paymentMethod={row.original.paymentMethod}
              cashBucket={row.original.cashBucket}
            />
            <div>{row.original.branchName ?? "—"}</div>
            {row.original.cashBucket === "DRAWER" ? (
              <div className="text-[11px] text-muted-foreground">
                وردية #{row.original.shiftId ?? "—"} · صاحب الدرج:{" "}
                {row.original.shiftOwnerName ?? "غير موثق"}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">
                {row.original.cashBucket === "TREASURY"
                  ? "الخزينة الإدارية"
                  : "لا يوجد موقع نقدي"}
              </div>
            )}
          </div>
        ),
      },
      {
        header: "المسؤولية والاعتماد",
        accessorKey: "createdByName",
        cell: ({ row }) => (
          <div className="min-w-40 space-y-1 text-xs">
            <div>
              نفّذ:{" "}
              <span className="font-medium">
                {row.original.createdByName ?? "غير موثق"}
              </span>
              {row.original.createdBy != null && (
                <span
                  className="font-mono text-[10px] text-muted-foreground"
                  dir="ltr"
                >
                  {" "}
                  #{row.original.createdBy}
                </span>
              )}
            </div>
            <div className="text-muted-foreground">
              اعتمد: {row.original.approvedByName ?? "—"}
            </div>
            <div className="text-[11px] text-muted-foreground">
              {row.original.approvalStatus ?? "بلا مسار اعتماد"}
            </div>
          </div>
        ),
      },
      {
        header: "الحالة والتوقيت",
        accessorKey: "createdAt",
        cell: ({ row }) => (
          <div className="min-w-36 space-y-1 text-xs">
            <div className="font-medium">{row.original.status ?? "—"}</div>
            <div dir="ltr">
              {row.original.documentDate
                ? fmtDate(row.original.documentDate)
                : "—"}
            </div>
            <div className="text-[11px] text-muted-foreground" dir="ltr">
              نُفذت: {fmtDT(row.original.createdAt)}
            </div>
            {row.original.approvedAt && (
              <div className="text-[11px] text-muted-foreground" dir="ltr">
                اعتُمدت: {fmtDT(row.original.approvedAt)}
              </div>
            )}
          </div>
        ),
      },
      {
        header: "التدقيق",
        accessorKey: "integrityWarnings",
        cell: ({ row }) => (
          <div className="flex max-w-52 flex-wrap gap-1">
            {row.original.integrityWarnings.length ? (
              row.original.integrityWarnings.map((warning) => (
                <span
                  key={warning}
                  className="rounded-full badge-status-cancelled px-2 py-0.5 text-[10px]"
                >
                  {MOVEMENT_WARNING_LABEL[warning] ?? warning}
                </span>
              ))
            ) : (
              <span className="text-xs text-muted-foreground">سليم</span>
            )}
          </div>
        ),
      },
    ],
    [],
  );

  // تصدير «الكل» لجدول الحركات (لا صفحة العرض الحالية فقط ٢٠ صفّاً) — نفس فلاتر الفرع/المدى الحاليّة.
  async function exportMovements() {
    setMovExporting(true);
    try {
      const allRows = await fetchAllPaged<MovementRow>(
        (offset, limit) =>
          utils.treasury.getRecentMovements
            .fetch({
              limit,
              offset,
              branchId: branchId ? Number(branchId) : undefined,
              from: movFrom || undefined,
              to: movTo || undefined,
            })
            .then((r) => ({ rows: r.rows as MovementRow[] })),
        { pageSize: 100 },
      );
      exportRows(allRows, {
        filename: "حركات-الخزينة",
        columns: [
          {
            key: "source",
            header: "نوع المستند",
            map: (r) => (r.source === "RECEIPT" ? "إيصال" : "مصروف"),
          },
          { key: "rawId", header: "معرّف المستند", map: (r) => r.rawId },
          {
            key: "voucherNumber",
            header: "رقم السند",
            map: (r) => r.voucherNumber ?? "",
          },
          {
            key: "referenceNumber",
            header: "المرجع",
            map: (r) => r.referenceNumber ?? "",
          },
          {
            key: "invoiceId",
            header: "الفاتورة",
            map: (r) => r.invoiceId ?? "",
          },
          {
            key: "workOrderId",
            header: "أمر الشغل",
            map: (r) => r.workOrderId ?? "",
          },
          {
            key: "reservationId",
            header: "الحجز",
            map: (r) => r.reservationId ?? "",
          },
          {
            key: "expenseId",
            header: "المصروف",
            map: (r) => r.expenseId ?? "",
          },
          {
            key: "ledgerEntryId",
            header: "القيد المحاسبي",
            map: (r) => r.ledgerEntryId ?? "",
          },
          {
            key: "documentDate",
            header: "تاريخ المستند",
            map: (r) => (r.documentDate ? fmtDate(r.documentDate) : ""),
          },
          {
            key: "createdAt",
            header: "وقت التنفيذ",
            map: (r) => fmtDT(r.createdAt),
          },
          {
            key: "direction",
            header: "الاتجاه",
            map: (r) => (r.direction === "IN" ? "وارد" : "صادر"),
          },
          { key: "amount", header: "المبلغ", map: (r) => Number(r.amount) },
          { key: "paymentMethodLabel", header: "الطريقة" },
          {
            key: "cashBucket",
            header: "مكان النقد",
            map: (r) =>
              r.cashBucket === "DRAWER"
                ? "درج"
                : r.cashBucket === "TREASURY"
                  ? "خزينة"
                  : "—",
          },
          {
            key: "branchName",
            header: "الفرع",
            map: (r) => r.branchName ?? "—",
          },
          { key: "shiftId", header: "الوردية", map: (r) => r.shiftId ?? "" },
          {
            key: "shiftOwnerName",
            header: "صاحب الدرج",
            map: (r) => r.shiftOwnerName ?? "",
          },
          {
            key: "description",
            header: "الوصف",
            map: (r) => r.description ?? "",
          },
          {
            key: "expensePayee",
            header: "الطرف / المستفيد",
            map: (r) => r.partyName ?? r.expensePayee ?? "",
          },
          {
            key: "expenseCategory",
            header: "الفئة",
            map: (r) => r.expenseCategory ?? "",
          },
          {
            key: "costCenter",
            header: "مركز التكلفة",
            map: (r) => r.costCenter ?? "",
          },
          {
            key: "createdByName",
            header: "نفّذ العملية",
            map: (r) =>
              r.createdByName ?? (r.createdBy ? `#${r.createdBy}` : ""),
          },
          {
            key: "approvedByName",
            header: "اعتمد العملية",
            map: (r) =>
              r.approvedByName ?? (r.approvedBy ? `#${r.approvedBy}` : ""),
          },
          {
            key: "approvalStatus",
            header: "حالة الاعتماد",
            map: (r) => r.approvalStatus ?? "",
          },
          {
            key: "approvedAt",
            header: "وقت الاعتماد",
            map: (r) => (r.approvedAt ? fmtDT(r.approvedAt) : ""),
          },
          { key: "status", header: "الحالة", map: (r) => r.status ?? "" },
          {
            key: "integrityWarnings",
            header: "ملاحظات التدقيق",
            map: (r) =>
              r.integrityWarnings
                .map((warning) => MOVEMENT_WARNING_LABEL[warning] ?? warning)
                .join("؛ "),
          },
        ],
      });
    } catch (e) {
      notify.err(e);
    } finally {
      setMovExporting(false);
    }
  }

  const totalDrawerAll = useMemo(
    () => sum(dashboardData?.drawerBalances.map((r) => r.expectedCash) ?? []),
    [dashboardData],
  );
  const totalTreasuryAll = useMemo(
    () => sum(dashboardData?.treasuryBalances.map((r) => r.balance) ?? []),
    [dashboardData],
  );

  const comparisonRows = useMemo(() => {
    if (!dashboardData) return [];
    const t = new Map<number, number>();
    for (const r of dashboardData.treasuryBalances)
      t.set(r.branchId, D(r.balance).toNumber());
    return dashboardData.drawerBalances.map((r) => ({
      branchId: r.branchId,
      branchName: r.branchName,
      drawer: D(r.expectedCash).toNumber(),
      treasury: t.get(r.branchId) ?? 0,
    }));
  }, [dashboardData]);

  return (
    <div className="mx-auto max-w-[1600px] space-y-2.5" dir="rtl">
      <PageHeader
        icon={<Vault aria-hidden className="h-5 w-5 text-primary" />}
        title={operationalOnly ? "العهدة والتمويل" : "لوحة الخزينة"}
        description={
          dashboardData?.generatedAt ? (
            <span className="tabular-nums" dir="ltr">
              آخر تحديث: {fmtRelativeShort(dashboardData.generatedAt)}
            </span>
          ) : undefined
        }
        actions={
          <>
            {!operationalOnly && canCreateVoucher && <Link href="/vouchers/receipt/new">
              <Button size="sm" variant="default" className="h-8 gap-1 text-xs"><ArrowDownLeft className="h-3.5 w-3.5" />سند قبض</Button>
            </Link>}
            {!operationalOnly && canCreateVoucher && <Link href="/vouchers/payment/new">
              <Button size="sm" variant="outline" className="h-8 gap-1 text-xs"><ArrowUpRight className="h-3.5 w-3.5" />سند صرف</Button>
            </Link>}
            {!operationalOnly && canCreateExpense && <Link href="/expenses/new">
              <Button size="sm" variant="outline" className="h-8 gap-1 text-xs"><ReceiptIcon className="h-3.5 w-3.5" />مصروف يومي</Button>
            </Link>}
            {!operationalOnly && canAccessTransfers && (
              <Link href="/treasury?tab=transfers">
                <Button size="sm" variant="outline" className="h-8 gap-1 text-xs"><Send className="h-3.5 w-3.5" />تحويل</Button>
              </Link>
            )}
            {treasuryOperationAllowed(me.data, "treasury.fundTreasury", isAdmin || isManager) && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 gap-1 text-xs"
                onClick={() => setFundOpen(true)}
                title="إيداع رأس مال / رصيد افتتاحيّ في الخزينة"
              >
                <Vault className="h-3.5 w-3.5" />
                تمويل الخزينة
              </Button>
            )}
            <ScopedBranchSelect
              className="h-8 text-xs"
              user={me.data}
              branches={branches.data}
              value={String(branchId)}
              onValueChange={(value) =>
                setBranchId(value ? Number(value) : "")
              }
              allOptionLabel="كل الفروع"
            />
            {!operationalOnly && <AppSelect
              className="h-8 text-xs"
              value={period}
              onValueChange={(value) => setPeriod(value as Period)}
            >
              {(["today", "yesterday", "week", "month"] as const).map((p) => (
                <option key={p} value={p}>
                  {PERIOD_AR[p]}
                </option>
              ))}
            </AppSelect>}
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              onClick={refreshAll}
              title="تحديث"
            >
              <RefreshCcw className="h-3.5 w-3.5 me-1" />
              تحديث
            </Button>
          </>
        }
      />

      {!operationalOnly && treasuryOperationAllowed(me.data, "delivery.partyBoard", true) && treasuryOperationAllowed(me.data, "delivery.deliveryUiFlags", true) && <DeliveryCustodyCard branchId={scopedBranchArg} />}

      <PendingHandoversSection
        canGovernHandovers={canGovernHandovers}
        canReassignHandovers={canReassignHandovers && treasuryOperationAllowed(me.data, "shifts.handoverRecipients", true)}
        pendingQueue={{ ...pendingQueue, data: canGovernHandovers ? pendingQueue.data : undefined }}
        handoverRecipients={{ ...handoverRecipients, data: canGovernHandovers && canReassignHandovers && treasuryOperationAllowed(me.data, "shifts.handoverRecipients", true) ? handoverRecipients.data : undefined }}
        reassignHandover={reassignHandover}
      />

      {(pendingHandovers.isLoading ||
        pendingHandovers.isError ||
        (pendingHandoversData?.length ?? 0) > 0) && (
        <section className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/5 p-4">
          <div className="mb-3 flex items-center gap-2">
            <Clock3 className="h-4 w-4 text-[var(--sem-warn)]" />
            <div>
              <h2 className="text-sm font-bold">عهد نقد بانتظار استلامك</h2>
              <p className="text-xs text-muted-foreground">
                لا يدخل المبلغ رصيد الخزينة حتى تؤكد أنك استلمته فعلياً.
              </p>
            </div>
          </div>
          <CustodyQueryNotice
            loading={pendingHandovers.isLoading}
            error={pendingHandovers.isError}
            loadingLabel="جارٍ تحميل عهد النقد المسندة إليك…"
            errorLabel="تعذّر تحميل عهد الاستلام المسندة إليك؛ لا يمكن افتراض عدم وجود عهد."
            onRetry={() => void pendingHandovers.refetch()}
          />
          {!pendingHandovers.isLoading && !pendingHandovers.isError && (
            <div className="grid gap-2">
              {pendingHandoversData?.map((handover) => {
                const accepting =
                  acceptHandover.isPending &&
                  acceptHandover.variables?.receiptId === handover.id;
                const hasVarianceCount = Boolean((handover as { hasVarianceCount?: boolean }).hasVarianceCount);
                const sameUserAlreadyCounted =
                  hasVarianceCount &&
                  (handover as { latestCountByUserId?: number | null }).latestCountByUserId != null &&
                  me.data?.id != null &&
                  Number((handover as { latestCountByUserId?: number | null }).latestCountByUserId) === Number(me.data.id);
                return (
                  <div
                    key={handover.id}
                    className="flex flex-wrap items-center gap-3 rounded-md border bg-card px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold tabular-nums" dir="ltr">
                          {handover.referenceNumber}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground" dir="ltr">
                          #{handover.id}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {handover.source === "CASH_DROP"
                            ? "سحب أثناء الوردية"
                            : "تسليم إغلاق وردية"}
                        </span>
                        {hasVarianceCount && (
                          <span className="rounded bg-[var(--sem-warn)]/15 px-1.5 py-0.5 text-xs font-bold text-[var(--sem-warn)]">
                            مسجّل فرق عدّ — رقم المصدر #{handover.id}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        <div>
                          الموظف الذي سُحب من ورديته:{" "}
                          <span className="font-medium text-foreground">
                            {handover.sourceEmployeeName ?? "غير مسجّل"}
                          </span>
                          {handover.sourceShiftId != null && (
                            <> · وردية #{handover.sourceShiftId}</>
                          )}
                        </div>
                        <div className="mt-0.5 tabular-nums" dir="ltr">
                          وقت السحب: {fmtDT(handover.createdAt)}
                        </div>
                      </div>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {sameUserAlreadyCounted
                        ? "بانتظار مراجعة فرق العد أو إعادة الإسناد لمستلم مستقل"
                        : "المبلغ المعلن مخفي حتى العد المستقل"}
                    </div>
                    <Button
                      size="sm"
                      onClick={() => {
                        setAcceptTarget(handover);
                        setAcceptBreakdown({});
                        setAcceptCounted("0.00");
                        setAcceptRequestId(newClientRequestId());
                      }}
                      disabled={!canAcceptHandover || acceptHandover.isPending || sameUserAlreadyCounted}
                      title={sameUserAlreadyCounted ? "سجّلت فرق عدّ مسبقاً — يلزم معالجة قضية الفرق أو إعادة الإسناد" : undefined}
                      className="gap-1.5"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      {accepting ? "جارٍ القبول…" : "عدّ واستلام"}
                    </Button>
                    {!hasVarianceCount &&
                      handover.source === "CASH_DROP" &&
                      handover.referenceNumber?.startsWith("CD-") && (
                        <CancelPendingCashDropButton
                          inReceiptId={Number(handover.id)}
                          referenceNumber={handover.referenceNumber}
                        />
                      )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      <Dialog open={canAcceptHandover && treasuryOperationAllowed(me.data, "treasury.pendingHandoverReceipts", true) && acceptTarget != null} onOpenChange={(open) => { if (!open && !acceptHandover.isPending) setAcceptTarget(null); }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>عدّ عهدة النقد {acceptTarget?.referenceNumber}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            عدّ الفئات فعلياً قبل المقارنة. إذا اختلف المجموع سيُحفظ الفرق وتبقى العهدة خارج الخزينة.
          </p>
          <CashCounter
            value={acceptBreakdown}
            onChange={(counts, total) => {
              setAcceptBreakdown(counts);
              setAcceptCounted(total);
            }}
            disabled={acceptHandover.isPending}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAcceptTarget(null)} disabled={acceptHandover.isPending}>إلغاء</Button>
            <Button
              disabled={!canAcceptHandover || !acceptTarget || !acceptRequestId || acceptHandover.isPending}
              onClick={() => {
                if (!acceptTarget) return;
                acceptHandover.mutate({
                  receiptId: acceptTarget.id,
                  countedCash: acceptCounted,
                  countedBreakdown: Object.fromEntries(Object.entries(acceptBreakdown).map(([key, value]) => [String(key), value])),
                  clientRequestId: acceptRequestId,
                });
              }}
            >
              {acceptHandover.isPending ? "جارٍ حفظ الجرد…" : "حفظ الجرد واعتماده"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══ صف ١: KPI cards ═══ */}
      {!operationalOnly && treasuryOperationAllowed(me.data, "treasury.getDashboard", true) && <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <TreasuryKpiCard
          icon={Wallet}
          label="النقد في الدروج"
          value={String(totalDrawerAll)}
          deltaPct={trendsData?.drawerTotal.deltaPct ?? null}
          deltaLabel="عن أمس"
          accent="green"
          loading={dashboard.isLoading || trends.isLoading}
        />
        {!hideTreasury && (
          <TreasuryKpiCard
            icon={Vault}
            label={
              scopedBranchArg != null
                ? `النقد في خزينة ${branches.data?.find((b) => b.id === scopedBranchArg)?.name ?? "فرعك"}`
                : canChooseBranch
                  ? "النقد في الخزائن — إجمالي الفروع"
                  : "النقد في خزينة فرعك"
            }
            value={totalTreasuryAll}
            deltaPct={trendsData?.treasuryTotal.deltaPct ?? null}
            deltaLabel="مقابل قبل اليوم"
            accent="purple"
            loading={dashboard.isLoading || trends.isLoading}
          />
        )}
        <TreasuryKpiCard
          icon={Layers}
          label="ورديات مفتوحة"
          value={String(dashboardData?.openShiftsCount ?? 0)}
          rawNumeric
          deltaPct={trendsData?.openShifts.deltaPct ?? null}
          deltaLabel="مقابل أمس"
          accent="blue"
          suffix="وردية"
          loading={dashboard.isLoading || trends.isLoading}
        />
        <TreasuryKpiCard
          icon={ArrowDownLeft}
          label="مقبوضات اليوم"
          value={dashboardData?.todayReceiptsTotal ?? "0"}
          deltaPct={trendsData?.todayReceipts.deltaPct ?? null}
          deltaLabel="عن أمس"
          accent="green"
          sparkline={trendsData?.todayReceipts.sparkline}
          loading={dashboard.isLoading || trends.isLoading}
        />
        <TreasuryKpiCard
          icon={ArrowUpRight}
          label="مصروفات اليوم"
          value={dashboardData?.todayExpensesTotal ?? "0"}
          deltaPct={trendsData?.todayExpenses.deltaPct ?? null}
          deltaLabel="عن أمس"
          accent="red"
          sparkline={trendsData?.todayExpenses.sparkline}
          loading={dashboard.isLoading || trends.isLoading}
        />
      </div>}

      {/* ═══ مطابقة جهاز البطاقة (الماستر) شاملةً الحركات الإدارية خارج الورديات (OP-07) ═══ */}
      {canViewTreasurySummary && cardRecon && (
        <CardTerminalReconciliationBanner
          data={cardRecon}
          shiftlessNetTotal={cardRecon.shiftlessNetTotal}
          periodLabel={PERIOD_AR[period]}
          fromYmd={summaryPeriod.from}
          toYmd={summaryPeriod.to}
        />
      )}

      {/* ═══ صف ٢: المخطّط الزمني + الدونات ═══ */}
      {!operationalOnly && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {treasuryOperationAllowed(me.data, "treasury.getCashFlowSeries", true) && (
            <div className="lg:col-span-2">
              <Suspense fallback={<div className="h-[300px] rounded-md border bg-card animate-pulse" />}>
                <CashFlowChart
                  data={cashFlowData ?? []}
                  loading={cashFlow.isLoading}
                />
              </Suspense>
            </div>
          )}
          {treasuryOperationAllowed(me.data, "treasury.getPaymentMethodBreakdown", true) && (
            <div>
              <Suspense fallback={<div className="h-[300px] rounded-md border bg-card animate-pulse" />}>
                <PaymentMethodDonut
                  data={breakdownData ?? []}
                  loading={breakdown.isLoading}
                  direction="in"
                />
              </Suspense>
            </div>
          )}
        </div>
      )}

      {/* ═══ صف ٣: بطاقات الفروع ═══ */}
      {!operationalOnly && treasuryOperationAllowed(me.data, "treasury.getDashboard", true) && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {dashboard.isLoading
          ? [1, 2].map((i) => (
              <div key={i} className="rounded-md border p-5 animate-pulse">
                <div className="h-9 w-9 rounded-lg bg-muted mb-3" />
                <div className="h-3 w-32 bg-muted rounded mb-3" />
                <div className="h-16 bg-muted rounded" />
              </div>
            ))
          : (dashboardData?.drawerBalances ?? []).map((dr) => {
              const tr = dashboardData?.treasuryBalances.find(
                (t) => t.branchId === dr.branchId,
              );
              const branchType = (branches.data?.find(
                (b) => b.id === dr.branchId,
              )?.type ?? null) as "MAIN" | "SALES" | null;
              const alerts: Array<{
                severity: "warning" | "danger" | "info";
                text: string;
              }> = [];
              if (dr.openShiftsCount === 0) {
                alerts.push({
                  severity: "info",
                  text: "لا ورديات مفتوحة في هذا الفرع الآن",
                });
              }
              if (!hideTreasury && tr && Number(tr.balance) < 0) {
                alerts.push({
                  severity: "danger",
                  text: `رصيد الخزينة سالب (${fmtAr(tr.balance)})`,
                });
              }
              return (
                <BranchBalanceCard
                  key={dr.branchId}
                  branchId={dr.branchId}
                  branchName={dr.branchName}
                  branchTypeBadge={branchType ?? undefined}
                  drawer={{
                    expected: dr.expectedCash,
                    opening: dr.totalOpening,
                    openShifts: dr.openShiftsCount,
                  }}
                  treasury={
                    !hideTreasury && tr ? { balance: tr.balance } : null
                  }
                  alerts={alerts}
                />
              );
            })}
      </div>}

      {/* ═══ صف ٤: مقارنة الفروع ═══ */}
      {!operationalOnly && treasuryOperationAllowed(me.data, "treasury.getDashboard", true) && comparisonRows.length >= 2 && (
        <Suspense fallback={<div className="h-[260px] rounded-md border bg-card animate-pulse" />}>
          <BranchComparisonChart
            data={comparisonRows}
            showTreasury={!hideTreasury}
            loading={dashboard.isLoading}
          />
        </Suspense>
      )}

      {/* ═══ صف ٥: جدول الحركات + الورديات ═══ */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        {!operationalOnly && treasuryOperationAllowed(me.data, "treasury.getRecentMovements", true) && <div className="rounded-md border bg-card p-4 lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold">آخر الحركات النقدية</h3>
            <span className="text-xs text-muted-foreground">
              <Building2 className="inline h-3 w-3" />{" "}
              {branchId
                ? branches.data?.find((b) => b.id === branchId)?.name
                : "كل الفروع المرئيّة"}
            </span>
          </div>
          {/* مدى تاريخ اختياري — بلا فلتر يبقى السلوك القديم (آخر ٢٠ حركة). */}
          <div className="mb-3 flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-muted-foreground">
                من تاريخ
              </label>
              <Input
                type="date"
                dir="ltr"
                className="h-8 w-36"
                value={movFrom}
                onChange={(e) => {
                  const v = e.target.value;
                  setMovFrom(v);
                  if (v && movTo && v > movTo) setMovTo(v);
                }}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-muted-foreground">
                إلى تاريخ
              </label>
              <Input
                type="date"
                dir="ltr"
                className="h-8 w-36"
                value={movTo}
                onChange={(e) => {
                  const v = e.target.value;
                  setMovTo(v);
                  if (v && movFrom && v < movFrom) setMovFrom(v);
                }}
              />
            </div>
            {(movFrom || movTo) && (
              <Button
                variant="ghost"
                size="sm"
                className="gap-1"
                onClick={() => {
                  setMovFrom("");
                  setMovTo("");
                }}
              >
                <X className="h-3 w-3" />
                مسح المدى
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="mr-auto"
              disabled={movExporting || !movementsData?.rows.length}
              onClick={() => void exportMovements()}
            >
              {movExporting ? "جارٍ التحضير…" : "تصدير Excel"}
            </Button>
          </div>
          <DataTable
            data={movementsData?.rows ?? []}
            columns={movementCols}
            loading={movements.isLoading}
            emptyText="لا حركات بعد."
            searchable={false}
            pageSize={MOV_PAGE}
          />
          <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
            <span dir="ltr">
              {movPage * MOV_PAGE + 1}–
              {movPage * MOV_PAGE + (movementsData?.rows.length ?? 0)}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={movPage === 0}
                onClick={() => setMovPage((p) => Math.max(0, p - 1))}
              >
                السابق
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!movementsData?.hasMore}
                onClick={() => setMovPage((p) => p + 1)}
              >
                التالي
              </Button>
            </div>
          </div>
        </div>}
        {!operationalOnly && treasuryOperationAllowed(me.data, "treasury.getOpenShifts", true) && <div className="lg:col-span-4">
          <OpenShiftsPanel
            shifts={openShiftsData ?? []}
            loading={openShifts.isLoading}
          />
        </div>}
      </div>

      <FundTreasuryDialog
        open={fundOpen && treasuryOperationAllowed(me.data, "treasury.fundTreasury", isAdmin || isManager)}
        onOpenChange={setFundOpen}
        defaultBranchId={
          branchId !== ""
            ? Number(branchId)
            : isManager && me.data?.branchId != null
              ? Number(me.data.branchId)
              : ""
        }
        isAdmin={isAdmin}
        branches={branches.data ?? []}
        onSuccess={refreshAll}
      />
    </div>
  );
}
