import { useDigitalGiftOperationAccess as useCommissionOperationAccess } from "@/lib/digitalGiftOperationAccess";
/* ============================================================================
 * شاشة «تشغيلات العمولة» — وحدة الأهداف والعمولات (S3). مرآة UX شاشة الرواتب.
 *
 * دورة الحياة: احتساب (مسوّدة) → اعتماد (SOD: المعتمِد ≠ المحتسِب) → يلتقطها مسيّر
 * الرواتب لنفس الشهر (S4). إعادة الاحتساب والحذف على المسوّدة فقط؛ إلغاء الاعتماد
 * ممنوع بعد الالتقاط أو وجود شهر أحدث (سلسلة الترحيل). كل الأرقام من الخادم (لقطات).
 * ========================================================================== */
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { CommissionDisburseDialog } from "@/components/commissions/CommissionDisburseDialog";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MonthPicker, thisMonth } from "@/components/form/MonthPicker";
import { confirm, confirmDelete } from "@/lib/confirm";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { exportRows } from "@/lib/export";
import { fmtDate } from "@/lib/date";
import { D, fmtAr, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { printCommissionStatementV2 } from "@/lib/printing/printCommissionV2";
import { Calculator, Check, FileDown, Link2, Printer, RotateCcw, ShieldCheck, Trash2, TrendingUp, Undo2, Wallet, XCircle } from "lucide-react";
import { Link } from "wouter";
import { useMemo, useState } from "react";


const STATUS_LABEL: Record<string, string> = { draft: "مسوّدة", approved: "معتمدة" };
const STATUS_CLS: Record<string, string> = { draft: "badge-stock-low", approved: "badge-status-active" };

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${STATUS_CLS[status] ?? "bg-muted text-muted-foreground"}`}>
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

/** شريط تقدّم الإنجاز — أخضر عند بلوغ الهدف، أزرق دونه. */
function AchievementBar({ pct }: { pct: number }) {
  const capped = Math.max(0, Math.min(pct, 130));
  const reached = pct >= 100;
  return (
    <div className="min-w-28">
      <div className="flex items-center justify-between text-2xs tabular-nums" dir="ltr">
        <span className={reached ? "text-money-positive font-bold" : "text-muted-foreground"}>{pct.toFixed(1)}%</span>
      </div>
      <div className="h-2 w-full rounded-full bg-muted overflow-hidden" role="progressbar" aria-label="نسبة تحقيق الهدف" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div
          className={`h-full rounded-full ${reached ? "bg-[var(--money-positive)]" : "bg-primary"}`}
          style={{ width: `${(capped / 130) * 100}%` }}
        />
      </div>
    </div>
  );
}

type RunDetail = NonNullable<RouterOutputs["commissions"]["runs"]["get"]>;
type RunLine = RunDetail["lines"][number];

export default function CommissionRuns() {
  const commissionAccess = useCommissionOperationAccess();
  const utils = trpc.useUtils();
  // FULL يفتح احتساب الفرع لمديره، لكنه لا يمنح اعتماد/إلغاء/حذف كشف الشركة.
  // سلطة الشركة = owner/admin أو مالية مركزية بلا فرع وممنوحة commissions=FULL.
  const me = trpc.auth.me.useQuery();
  const hasFull = !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "commissions", "FULL", ["manager"]);
  const isCompanyAuthority = me.data?.role === "admin" || me.data?.isOwner === true ||
    (me.data?.role === "accountant" && me.data?.branchId == null);
  const legacyCompute = hasFull && (isCompanyAuthority || (me.data?.role === "manager" && me.data?.branchId != null));
  const canCompute = commissionAccess.can("commissions.runs.compute", legacyCompute);
  const canRequestApproval = commissionAccess.can("commissions.runs.approve", legacyCompute);
  const canApproveCompany = hasFull && isCompanyAuthority;
  const runsQ = commissionAccess.query("commissions.runs.list", trpc.commissions.runs.list.useQuery(undefined, { enabled: commissionAccess.can("commissions.runs.list") }));
  const runs = runsQ.data ?? [];
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const effectiveId = selectedId ?? (runs.length ? Number(runs[0].id) : null);
  const runQ = commissionAccess.query("commissions.runs.get", trpc.commissions.runs.get.useQuery({ id: effectiveId ?? 0 }, { enabled: commissionAccess.can("commissions.runs.get") && (effectiveId != null) }));
  const run = runQ.data ?? null;

  const [computeOpen, setComputeOpen] = useState(false);
  const [disburseOpen, setDisburseOpen] = useState(false);
  const [computePeriod, setComputePeriod] = useState(thisMonth());
  const [detailLine, setDetailLine] = useState<RunLine | null>(null);
  const [approvalReason, setApprovalReason] = useState("");
  const [approvalRequestKey, setApprovalRequestKey] = useState(() => crypto.randomUUID());

  const refresh = async () => {
    await Promise.all([
      utils.commissions.runs.list.invalidate(),
      utils.commissions.runs.get.invalidate(),
      utils.commissions.runs.approvalRequests.invalidate(),
    ]);
  };

  const compute = trpc.commissions.runs.compute.useMutation({
    onSuccess: async (r) => {
      notify.ok(r.recomputed ? "أُعيد احتساب كشف الشهر" : "احتُسب كشف عمولات الشهر (مسوّدة)");
      setComputeOpen(false);
      setSelectedId(r.runId);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const approve = trpc.commissions.runs.approve.useMutation({
    onSuccess: async (res) => {
      if (res.status === "APPROVED") {
        notify.ok(
          res.scopeBranchId == null
            ? "اعتمدت تشغيلة عمولات الشركة مباشرة بصلاحية المالك"
            : "اعتمد طلب الفرع مباشرة بصلاحية المالك",
          res.runApproval?.requiresPayrollRegeneration
            ? "يوجد مسير رواتب مسودة لهذا الشهر — اعد توليده من شاشة الرواتب ليلتقط العمولة المعتمدة."
            : undefined,
        );
      } else {
        notify.ok("ارسل طلب الاعتماد بانتظار مراجع مستقل");
      }
      setApprovalReason("");
      setApprovalRequestKey(crypto.randomUUID());
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const remove = trpc.commissions.runs.remove.useMutation({
    onSuccess: async () => { notify.ok("حُذفت المسوّدة"); setSelectedId(null); await refresh(); },
    onError: (e) => notify.err(e),
  });

  const lines = run?.lines ?? [];
  const isDraft = run?.status === "draft";
  const busy = compute.isPending || approve.isPending || remove.isPending;

  const stats = useMemo(() => {
    const netBase = run ? round2(D(run.totalBaseSales).minus(D(run.totalBaseReturns))).toFixed(2) : "0";
    let reached = 0;
    let withTarget = 0;
    let carryNeg = D(0);
    let effectiveSum = D(0);
    for (const l of lines) {
      if (l.targetAmount != null) {
        withTarget++;
        if (l.achievementPct != null && D(l.achievementPct).gte(100)) reached++;
      }
      carryNeg = carryNeg.plus(D(l.carryOut));
      effectiveSum = effectiveSum.plus(D(l.effectiveBase));
    }
    return {
      netBase,
      commission: run?.totalCommission ?? "0",
      reached,
      withTarget,
      carryNeg: round2(carryNeg).toFixed(2),
      effectiveSum: round2(effectiveSum).toFixed(2),
    };
  }, [run, lines]);

  function printStatement(l: RunLine) {
    if (!run) return;
    const d = (l.detail ?? {}) as { tierMode?: "TARGET_PCT" | "AMOUNT_SLAB"; tierThreshold?: string | null; planName?: string };
    printCommissionStatementV2({
      runId: Number(run.id),
      period: run.period,
      statusLabel: STATUS_LABEL[run.status] ?? run.status,
      employeeName: l.employeeName,
      position: l.position,
      planName: l.planName ?? d.planName ?? "—",
      tierMode: d.tierMode ?? "TARGET_PCT",
      baseSales: l.baseSales,
      baseReturns: l.baseReturns,
      consignDeduction: l.baseConsignDeduction,
      carryIn: l.carryIn,
      effectiveBase: l.effectiveBase,
      targetAmount: l.targetAmount,
      achievementPct: l.achievementPct,
      tierApplied: l.tierIndex != null,
      tierThreshold: d.tierThreshold,
      ratePct: l.ratePct,
      fixedBonus: l.fixedBonus,
      commissionAmount: l.commissionAmount,
      carryOut: l.carryOut,
      computedAt: fmtDate(run.computedAt),
    });
  }

  function exportExcel() {
    if (!run) return;
    exportRows(lines, {
      filename: `عمولات-${run.period}`,
      title: `كشف عمولات ${run.period} — ${STATUS_LABEL[run.status]}`,
      columns: [
        { key: "employeeName", header: "الموظف" },
        { key: "planName", header: "الخطة" },
        { key: "baseSales", header: "المبيعات", money: true },
        { key: "baseReturns", header: "المرتجعات", money: true },
        { key: "carryIn", header: "مرحَّل من السابق", money: true },
        { key: "effectiveBase", header: "المبلغ المحتسَب عليه", money: true },
        { key: "targetAmount", header: "الهدف", money: true },
        { key: "achievementPct", header: "نسبة التحقيق ٪" },
        { key: "ratePct", header: "النسبة ٪" },
        { key: "fixedBonus", header: "مكافأة ثابتة", money: true },
        { key: "commissionAmount", header: "العمولة", money: true },
        { key: "carryOut", header: "يُرحَّل للقادم", money: true },
      ],
    });
  }

  /*
   * أعمدة كشف العمولات — تُبنى في العَرض لأنّها تُغلِق على `run`/`stats` (صفّ الإجماليات)
   * وعلى `printStatement`/`setDetailLine`. صفُّ الإجماليات صار `footer` على الأعمدة
   * فيُصيَّر في `<tfoot>` محاذياً لأعمدته بدل صفٍّ يدويّ داخل `<tbody>`.
   */
  const columns: ColumnDef<RunLine, unknown>[] = [
    {
      id: "employee",
      header: "الموظف",
      accessorFn: (l) => l.employeeName,
      cell: ({ row }) => {
        const l = row.original;
        const detail = (l.detail ?? {}) as { planName?: string };
        return (
          <div className="flex items-center gap-2.5">
            <EmpAvatar name={l.employeeName} color={l.colorTag} photoUrl={l.photoUrl} sizePx={32} />
            <div className="min-w-0">
              <div className="font-medium text-sm whitespace-nowrap">{l.employeeName}</div>
              {/* اسم الخطة قد يطول — يُقصّ بدل توسيع العمود ودفع الجدول خارج الشاشة. */}
              <div className="max-w-[11rem] truncate text-2xs text-muted-foreground" title={l.planName ?? detail.planName ?? undefined}>
                {l.planName ?? detail.planName ?? "—"}
              </div>
            </div>
          </div>
        );
      },
      footer: () => "الإجمالي",
    },
    {
      id: "baseSales",
      header: "المبيعات",
      accessorFn: (l) => iqd(l.baseSales),
      meta: { kind: "money" },
      cell: ({ row }) => iqd(row.original.baseSales),
      footer: () => (run ? iqd(run.totalBaseSales) : null),
    },
    {
      id: "baseReturns",
      header: "المرتجعات",
      accessorFn: (l) => (D(l.baseReturns).gt(0) ? `−${iqd(l.baseReturns)}` : "—"),
      meta: { kind: "money" },
      cell: ({ row }) => (
        <span className="text-money-negative">{D(row.original.baseReturns).gt(0) ? `−${iqd(row.original.baseReturns)}` : "—"}</span>
      ),
      footer: () => (run ? <span className="text-money-negative">−{iqd(run.totalBaseReturns)}</span> : null),
    },
    {
      id: "baseConsignDeduction",
      header: "خصم الأمانة",
      accessorFn: (l) => (D(l.baseConsignDeduction ?? "0").gt(0) ? `−${iqd(l.baseConsignDeduction)}` : "—"),
      meta: { kind: "money" },
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          {D(row.original.baseConsignDeduction ?? "0").gt(0) ? `−${iqd(row.original.baseConsignDeduction)}` : "—"}
        </span>
      ),
    },
    {
      // بلا اختصارٍ غامض: تسميةٌ مفهومة تُلَفّ خيرٌ من ترويسةٍ مبتورة.
      id: "carryIn",
      header: "مرحَّل من السابق",
      accessorFn: (l) => (D(l.carryIn).isZero() ? "—" : iqd(l.carryIn)),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="text-muted-foreground">{D(row.original.carryIn).isZero() ? "—" : iqd(row.original.carryIn)}</span>,
    },
    {
      id: "effectiveBase",
      header: "المبلغ المحتسَب عليه",
      accessorFn: (l) => iqd(l.effectiveBase),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="font-medium">{iqd(row.original.effectiveBase)}</span>,
      footer: () => (run ? iqd(stats.effectiveSum) : null),
    },
    {
      id: "targetAmount",
      header: "هدفه",
      accessorFn: (l) => (l.targetAmount != null ? iqd(l.targetAmount) : "—"),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.targetAmount != null ? iqd(row.original.targetAmount) : "—"}</span>,
    },
    {
      id: "achievementPct",
      header: "نسبة التحقيق",
      accessorFn: (l) => {
        const detail = (l.detail ?? {}) as { noTarget?: boolean };
        if (l.achievementPct != null) return `${fmtAr(l.achievementPct)}%`;
        return detail.noTarget ? "بلا هدف" : "—";
      },
      meta: { align: "center" },
      cell: ({ row }) => {
        const l = row.original;
        const detail = (l.detail ?? {}) as { noTarget?: boolean };
        return l.achievementPct != null ? (
          <AchievementBar pct={Number(l.achievementPct)} />
        ) : detail.noTarget ? (
          <span className="inline-block rounded-full px-2 py-0.5 text-2xs badge-stock-low">بلا هدف</span>
        ) : (
          <span className="text-muted-foreground text-xs">—</span>
        );
      },
    },
    {
      id: "tier",
      header: "المستوى المطبَّق",
      accessorFn: (l) => (l.tierIndex != null ? `${fmtAr(l.ratePct)}%${D(l.fixedBonus).gt(0) ? ` +${iqd(l.fixedBonus)}` : ""}` : "—"),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => {
        const l = row.original;
        return (
          <span className="text-xs">
            {l.tierIndex != null ? `${fmtAr(l.ratePct)}%${D(l.fixedBonus).gt(0) ? ` +${iqd(l.fixedBonus)}` : ""}` : "—"}
          </span>
        );
      },
    },
    {
      id: "perInvoice",
      header: "عمولة الفواتير",
      accessorFn: (l) => {
        const d = (l.detail ?? {}) as { perInvoiceCommission?: string; eligibleInvoiceShareCount?: string };
        return D(d.perInvoiceCommission ?? "0").gt(0) ? iqd(d.perInvoiceCommission) : "—";
      },
      meta: { kind: "money" },
      cell: ({ row }) => {
        const d = (row.original.detail ?? {}) as {
          perInvoiceCommission?: string;
          eligibleInvoiceShareCount?: string;
          splitSuspectCount?: number;
        };
        const hasPerInv = D(d.perInvoiceCommission ?? "0").gt(0);
        const suspects = Number(d.splitSuspectCount ?? 0);
        return (
          <div className="space-y-0.5 text-xs">
            <span>{hasPerInv ? iqd(d.perInvoiceCommission) : "—"}</span>
            {hasPerInv && d.eligibleInvoiceShareCount && (
              <div className="text-2xs text-muted-foreground tabular-nums">
                حصة: {Number(d.eligibleInvoiceShareCount).toFixed(2)}
              </div>
            )}
            {me.data?.isOwner && suspects > 0 && (
              <div className="text-2xs font-semibold text-[var(--sem-warn)]">
                تجزئة مشتبهة: {suspects}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: "historicalClawback",
      header: "استرداد عكسي",
      accessorFn: (l) => {
        const d = (l.detail ?? {}) as { historicalClawback?: string };
        return D(d.historicalClawback ?? "0").gt(0) ? `−${iqd(d.historicalClawback)}` : "—";
      },
      meta: { kind: "money" },
      cell: ({ row }) => {
        const d = (row.original.detail ?? {}) as { historicalClawback?: string };
        return (
          <span className="text-money-negative font-semibold">
            {D(d.historicalClawback ?? "0").gt(0) ? `−${iqd(d.historicalClawback)}` : "—"}
          </span>
        );
      },
    },
    {
      id: "commissionAmount",
      header: "عمولته",
      accessorFn: (l) => iqd(l.commissionAmount),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="font-bold">{iqd(row.original.commissionAmount)}</span>,
      footer: () => (run ? iqd(run.totalCommission) : null),
    },
    {
      id: "carryOut",
      header: "يُرحَّل للقادم",
      accessorFn: (l) => (D(l.carryOut).isZero() ? "—" : iqd(l.carryOut)),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="text-money-negative">{D(row.original.carryOut).isZero() ? "—" : iqd(row.original.carryOut)}</span>,
      footer: () => (run ? <span className="text-money-negative">{iqd(stats.carryNeg)}</span> : null),
    },
    {
      /* ترويسةٌ مسمّاة لا فارغة: الجدول أحدَ عشرَ عموداً ⇒ يظهر منتقي أعمدة DataTable،
         وعمودٌ بترويسةٍ فارغة يُصيَّر فيه بنداً بلا اسم يُخفي «كشف/تفاصيل» بلا دليلٍ لإعادته. */
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: false },
      cell: ({ row }) => (
        <span className="whitespace-nowrap">
          <button onClick={() => printStatement(row.original)} className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1">
            <Printer className="size-3.5" aria-hidden /> كشف
          </button>
          <button onClick={() => setDetailLine(row.original)} className="text-xs text-muted-foreground font-medium hover:underline ms-3">
            تفاصيل
          </button>
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="احتساب العمولات الشهري"
        description="احتساب صافي مبيعات الشهر وتطبيق خطط العمولة تمهيداً لاعتمادها وصرفها في مسيّر الرواتب."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <div className="w-60 shrink-0">
              <AppSelect
                className="h-8.5"
                value={effectiveId != null ? String(effectiveId) : ""}
                onValueChange={(next) => setSelectedId(next ? Number(next) : null)}
                aria-label="كشف الشهر"
              >
                {runs.length === 0 && <option value="">لا كشوف بعد</option>}
                {runs.map((r) => (
                  <option key={r.id} value={String(r.id)}>
                    عمولات {r.period} — {STATUS_LABEL[r.status]}
                  </option>
                ))}
              </AppSelect>
            </div>
            {canCompute && (
              <Button size="sm" onClick={() => setComputeOpen(true)} disabled={busy}>
                <Calculator className="size-4" /> احتساب شهر
              </Button>
            )}
          </div>
        }
      />

      {canApproveCompany && (
        <CommissionApprovalQueue
          userId={Number(me.data?.id ?? 0)}
          isOwner={me.data?.isOwner === true}
          onChanged={refresh}
        />
      )}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <Wallet className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="text-muted-foreground">المبيعات المحتسَبة:</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{iqd(stats.effectiveSum)}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <Check className="size-3.5 text-money-positive" aria-hidden />
          <span className="text-muted-foreground">إجمالي العمولات:</span>
          <span className="font-extrabold tabular-nums text-money-positive" dir="ltr">{iqd(stats.commission)}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <TrendingUp className="size-3.5 text-primary" aria-hidden />
          <span className="text-muted-foreground">حقّقوا هدفهم:</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{`${stats.reached}/${stats.withTarget}`}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <Undo2 className="size-3.5 text-money-negative" aria-hidden />
          <span className="text-muted-foreground">يُرحَّل للشهر القادم:</span>
          <span className="font-extrabold tabular-nums text-money-negative" dir="ltr">{iqd(stats.carryNeg)}</span>
        </div>
      </div>

      {run && (
        <div className="flex items-center gap-2 flex-wrap">
          <StatusBadge status={run.status} />
          <span className="text-sm text-muted-foreground">عمولات {run.period} — {run.employeeCount} موظف</span>
          {run.payrollRunId != null && (
            <Link href="/hr?tab=payroll" className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary hover:underline">
              <Link2 className="size-3" aria-hidden /> أُدرجت في مسيّر رواتب {run.period}
            </Link>
          )}
          {run.status === "approved" && run.payrollRunId == null && run.standaloneDisbursed && (
            <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium badge-status-active">
              <Check className="size-3" aria-hidden /> صرفت مستقلة ({run.standaloneDisbursedCount} موظف)
            </span>
          )}
          <div className="flex-1" />
          {run.status === "approved" &&
            run.payrollRunId == null &&
            !run.standaloneDisbursed &&
            (run.positiveLineCount ?? 0) > (run.standaloneDisbursedCount ?? 0) &&
            canApproveCompany && (
              <Button size="sm" onClick={() => setDisburseOpen(true)} disabled={busy}>
                <Wallet className="size-4" /> صرف العمولات مستقلا
              </Button>
            )}
          <Button variant="outline" size="sm" onClick={exportExcel} disabled={lines.length === 0}>
            <FileDown className="size-4" /> Excel
          </Button>
          {isDraft && (canCompute || canRequestApproval || canApproveCompany) && (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!canCompute || busy}
                onClick={async () => {
                  if (!(await confirm({ variant: "warning", title: `إعادة احتساب عمولات ${run.period}`, description: `${canApproveCompany ? "ستُستبدل كل أسطر الشركة" : "ستُستبدل أسطر فرعك فقط"} بأرقام المبيعات والخطط والأهداف كما هي الآن. متابعة؟`, confirmText: "إعادة الاحتساب" }))) return;
                  compute.mutate({ period: run.period });
                }}
              >
                <RotateCcw className="size-4" /> إعادة الاحتساب
              </Button>
              <Input
                value={approvalReason}
                onChange={(e) => setApprovalReason(e.target.value)}
                className="h-9 w-56"
                aria-label={canApproveCompany ? "سبب طلب اعتماد الشركة" : "سبب طلب اعتماد الفرع"}
                placeholder={canApproveCompany ? "سبب طلب اعتماد الشركة" : "سبب طلب اعتماد الفرع"}
              />
              <Button
                size="sm"
                disabled={!canRequestApproval || busy || approvalReason.trim().length < 3}
                onClick={async () => {
                  const scopeLabel = canApproveCompany ? "الشركة" : "الفرع";
                  const immediateOwnerCompanyApproval = canApproveCompany && me.data?.isOwner === true;
                  if (!(await confirm({
                    variant: "warning",
                    title: immediateOwnerCompanyApproval
                      ? `اعتماد كشف شركة عمولات ${run.period} وإقفاله فوراً`
                      : `طلب اعتماد ${scopeLabel} لعمولات ${run.period}`,
                    description: immediateOwnerCompanyApproval
                      ? `سيُعتمد كشف الشركة ويُقفل فوراً بإجمالي ${iqd(run.totalCommission)} د.ع ويُتاح التقاطه في مسيّر الرواتب.`
                      : `سينشأ طلب صفر الأثر بإجمالي ظاهر ${iqd(run.totalCommission)} د.ع. لا تُقفل التشغيلة ولا تنتقل للرواتب قبل قرار مراجع شركة مستقل.`,
                    confirmText: immediateOwnerCompanyApproval ? "اعتماد وإقفال الآن" : "إرسال الطلب",
                  }))) return;
                  approve.mutate({
                    id: Number(run.id),
                    requestKey: approvalRequestKey,
                    reason: approvalReason.trim(),
                  });
                }}
              >
                <ShieldCheck className="size-4" />{" "}
                {canApproveCompany
                  ? me.data?.isOwner
                    ? "اعتماد كشف الشركة"
                    : "طلب اعتماد الشركة"
                  : "طلب اعتماد الفرع"}
              </Button>
              {canApproveCompany && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-destructive"
                    disabled={busy}
                    onClick={async () => {
                      if (!(await confirmDelete({ description: `حذف مسوّدة عمولات ${run.period} وكل أسطرها (${run.employeeCount} موظف)؟` }))) return;
                      remove.mutate({ id: Number(run.id) });
                    }}
                  >
                    <Trash2 className="size-4" /> حذف مسوّدة الشركة
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{run ? `عمولات ${run.period} — ${lines.length} موظف` : "احتساب العمولات الشهري"}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {/* كل الأسطر معروضةٌ دفعةً واحدة (pageSize=Infinity) كما كانت: صفُّ الإجماليات
              يخصّ الكشف كلَّه، وترقيمُه إلى صفحاتٍ يجعل الإجماليّ يبدو إجماليَّ صفحة. */}
          <DataTable<RunLine>
            columns={columns}
            data={lines}
            pageSize={Infinity}
            loading={runQ.isLoading && effectiveId != null}
            errorState={{ isError: runQ.isError, message: runQ.error?.message, onRetry: () => void runQ.refetch() }}
            emptyText={runs.length === 0 ? "لا كشوف عمولات بعد — اضغط «احتساب شهر» للبدء." : "لا أسطر في كشف هذا الشهر."}
            searchPlaceholder="بحث باسم الموظف…"
          />
        </CardContent>
      </Card>

      {/* حوار احتساب شهر */}
      <Dialog open={computeOpen} onOpenChange={(o) => !o && setComputeOpen(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>احتساب عمولات شهر</DialogTitle>
            <DialogDescription>
              لكل بائع: صافي فواتيره (بعد الخصم) ناقص مرتجعات الشهر — والمرتجع يُخصم من البائع الأصلي لا من غيره —
              ثمّ يُضاف المرحَّل من الشهر السابق. فاتورة أمر الشغل تُحسب لمن أنشأ أمر الشغل لا لمن سلّمه.
              وإن خرج المجموع سالباً رُحِّل إلى الشهر التالي.
            </DialogDescription>
          </DialogHeader>
          <div className="py-2 flex justify-center">
            <MonthPicker value={computePeriod} onChange={setComputePeriod} max={thisMonth()} ariaLabel="شهر الاحتساب" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setComputeOpen(false)}>إلغاء</Button>
            <Button onClick={() => compute.mutate({ period: computePeriod })} disabled={!canCompute || compute.isPending}>
              {compute.isPending ? "جارٍ الاحتساب…" : "احتساب"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CommissionDisburseDialog
        open={disburseOpen}
        onOpenChange={setDisburseOpen}
        run={run}
        isOwner={me.data?.isOwner === true}
        defaultBranchId={me.data?.branchId ?? null}
        onDisbursed={refresh}
      />

      {/* حوار تفاصيل سطر */}
      <Dialog open={!!detailLine} onOpenChange={(o) => !o && setDetailLine(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>تفاصيل الاحتساب — {detailLine?.employeeName}</DialogTitle></DialogHeader>
          {detailLine && (() => {
            const d = (detailLine.detail ?? {}) as {
              planName?: string; tierMode?: string; tierThreshold?: string | null;
              saleEntryCount?: number; returnEntryCount?: number; noTarget?: boolean;
            };
            const row = (label: string, value: React.ReactNode, cls = "") => (
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{label}</span>
                <span className={`tabular-nums ${cls}`} dir="ltr">{value}</span>
              </div>
            );
            return (
              <div className="space-y-2 py-1">
                {row("الخطة", d.planName ?? detailLine.planName ?? "—")}
                {row("عدد فواتير البيع / المرتجع", `${d.saleEntryCount ?? 0} / ${d.returnEntryCount ?? 0}`)}
                {row("المبيعات", iqd(detailLine.baseSales))}
                {row("المرتجعات", `−${iqd(detailLine.baseReturns)}`, "text-money-negative")}
                {row("مرحَّل من الشهر السابق", iqd(detailLine.carryIn))}
                <div className="border-t pt-2">{row("المبلغ المحتسَب عليه", iqd(detailLine.effectiveBase), "font-bold")}</div>
                {detailLine.targetAmount != null && row("هدفه الشهري", iqd(detailLine.targetAmount))}
                {detailLine.achievementPct != null && row("نسبة تحقيق الهدف", `${fmtAr(detailLine.achievementPct)}%`)}
                {d.noTarget && (
                  <p className="text-xs text-destructive">لا هدف محدَّداً لهذا الشهر — وخطة «حسب نسبة تحقيق الهدف» بلا هدف تعطي صفراً. حدّد هدفه من تبويب «الأهداف الشهرية» ثم أعد الاحتساب.</p>
                )}
                {row(
                  "المستوى المطبَّق",
                  detailLine.tierIndex != null ? `من ${d.tierThreshold ?? "?"} ← ${fmtAr(detailLine.ratePct)}%` : "لم يبلغ أي مستوى",
                )}
                {D(detailLine.fixedBonus).gt(0) && row("مكافأة ثابتة", `+${iqd(detailLine.fixedBonus)}`, "text-money-positive")}
                <div className="border-t pt-2">{row("العمولة المستحقّة", iqd(detailLine.commissionAmount), "font-bold text-money-positive")}</div>
                {!D(detailLine.carryOut).isZero() && row("يُرحَّل للشهر القادم", iqd(detailLine.carryOut), "text-money-negative")}
              </div>
            );
          })()}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDetailLine(null)}>إغلاق</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CommissionApprovalQueue({ userId, isOwner, onChanged }: { userId: number; isOwner: boolean; onChanged: () => Promise<void> }) {
  const commissionAccess = useCommissionOperationAccess();
  const pending = commissionAccess.query("commissions.runs.approvalRequests", trpc.commissions.runs.approvalRequests.useQuery({ status: "PENDING" }, { enabled: commissionAccess.can("commissions.runs.approvalRequests") }));
  const [rejectReasons, setRejectReasons] = useState<Record<number, string>>({});
  const approve = trpc.commissions.runs.approveRequest.useMutation({
    onSuccess: async (result) => {
      notify.ok(result.request.scopeBranchId == null ? "اعتُمد طلب الشركة وأُقفلت التشغيلة" : "اعتُمد نطاق الفرع بلا تغيير تشغيلة الشركة");
      if (result.runApproval?.requiresPayrollRegeneration) {
        notify.errBig(
          "مسيّر رواتب هذا الشهر ما يزال مسوّدة",
          "أعد توليد المسيّر من تبويب «الرواتب» كي يلتقط العمولة المعتمدة.",
        );
      }
      await onChanged();
    },
    onError: (e) => notify.err(e),
  });
  const reject = trpc.commissions.runs.rejectRequest.useMutation({
    onSuccess: async () => { notify.ok("رُفض طلب الاعتماد بلا تغيير للتشغيلة"); await onChanged(); },
    onError: (e) => notify.err(e),
  });
  const rows = pending.data ?? [];
  if (!pending.isLoading && !pending.isError && rows.length === 0) {
    return null;
  }
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center justify-between gap-3 text-base">
          <span className="flex items-center gap-2"><ShieldCheck className="size-4" aria-hidden /> طلبات اعتماد العمولات</span>
          {!pending.isError ? <span className="rounded-full border px-2 py-0.5 text-xs">{rows.length} معلّق</span> : null}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {pending.isLoading ? (
          <p className="text-sm text-muted-foreground">جارٍ تحميل الطلبات…</p>
        ) : pending.isError ? (
          <ErrorState onRetry={() => void pending.refetch()} />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">لا طلبات اعتماد معلقة.</p>
        ) : (
          <div className="space-y-3">
            {rows.map((row) => {
              const own = !isOwner && Number(row.requestedBy) === userId;
              const reason = rejectReasons[Number(row.id)] ?? "";
              const payload = (row.payload ?? {}) as { totalCommission?: string; employeeCount?: number };
              return (
                <article key={row.id} className="rounded-lg border p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-bold">#{row.id} — عمولات {row.period} — {row.scopeBranchId == null ? "الشركة" : `الفرع #${row.scopeBranchId}`}</p>
                      <p className="text-xs text-muted-foreground">{payload.employeeCount ?? 0} موظف · {iqd(payload.totalCommission ?? "0")} د.ع · الطالب: {row.requesterName}</p>
                      <p className="mt-1 text-sm">{row.reason}</p>
                    </div>
                    {own && <span className="rounded-full border px-2 py-0.5 text-xs">طلبك — يلزم مراجع آخر</span>}
                  </div>
                  <div className="mt-3 grid gap-2 md:grid-cols-[1fr_auto_auto]">
                    <Input
                      value={reason}
                      onChange={(e) => setRejectReasons((old) => ({ ...old, [Number(row.id)]: e.target.value }))}
                      aria-label={`سبب رفض طلب الاعتماد رقم ${row.id}`}
                      placeholder="سبب الرفض (عند الرفض)"
                      disabled={own}
                    />
                    <Button
                      size="sm"
                      disabled={own || approve.isPending || reject.isPending}
                      onClick={async () => {
                        const companyEffect = row.scopeBranchId == null;
                        const ok = await confirm({
                          variant: "warning",
                          title: `اعتماد طلب العمولات #${row.id}`,
                          description: companyEffect
                            ? "سيُقفل كشف الشركة ويصبح قابلاً للالتقاط في الرواتب، بعد مطابقة النسخة وفصل المهام داخل معاملة واحدة."
                            : "سيُعتمد طلب نطاق الفرع فقط؛ لا تُقفل تشغيلة الشركة ولا تنتقل للرواتب حتى اعتماد طلب الشركة المستقل.",
                          confirmText: "اعتماد",
                        });
                        if (ok) approve.mutate({
                          id: Number(row.id),
                          expectedVersion: Number(row.baseRunVersion),
                          decisionKey: `commission-approve-${row.id}-${userId}`,
                        });
                      }}
                    >
                      <ShieldCheck className="size-4" aria-hidden /> اعتماد
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-destructive"
                      disabled={own || reason.trim().length < 3 || approve.isPending || reject.isPending}
                      onClick={() => reject.mutate({
                        id: Number(row.id),
                        expectedVersion: Number(row.baseRunVersion),
                        decisionKey: `commission-reject-${row.id}-${userId}`,
                        reason: reason.trim(),
                      })}
                    >
                      <XCircle className="size-4" aria-hidden /> رفض
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
