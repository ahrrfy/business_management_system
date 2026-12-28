import { useDigitalGiftOperationAccess as useCommissionOperationAccess } from "@/lib/digitalGiftOperationAccess";
/* ============================================================================
 * شاشة «تشغيلات العمولة» — وحدة الأهداف والعمولات (S3). مرآة UX شاشة الرواتب.
 *
 * دورة الحياة: احتساب (مسوّدة) → اعتماد (SOD: المعتمِد ≠ المحتسِب) → يلتقطها مسيّر
 * الرواتب لنفس الشهر (S4) أو تُصرف مستقلة. إعادة الفتح وعكس الصرف وفك تعليق
 * الكروت الرقمية محصورة بالمالك النشط مع تدقيق كامل. كل الأرقام من الخادم (لقطات).
 * ========================================================================== */
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { CommissionDisburseDialog } from "@/components/commissions/CommissionDisburseDialog";
import {
  buildStatementData,
  CommissionReverseDisburseDialog,
  ComputeRunDialog,
  DigitalPayoutHoldDialog,
  exportCommissionRunExcel,
  ReopenRunDialog,
  RunLineDetailDialog,
  STATUS_CLS,
  STATUS_LABEL,
  type LineDetailShape,
  type RunLine,
} from "@/components/commissions/CommissionRunLifecycleDialogs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { thisMonth } from "@/components/form/MonthPicker";
import { confirm, confirmDelete } from "@/lib/confirm";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { D, fmtAr, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import {
  printCommissionStatementThermal,
  printCommissionStatementV2,
} from "@/lib/printing/printCommissionV2";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import {
  AlertTriangle,
  Ban,
  Calculator,
  Check,
  FileDown,
  Link2,
  Printer,
  Receipt,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TrendingUp,
  Undo2,
  Unlock,
  Wallet,
  XCircle,
} from "lucide-react";
import { Link } from "wouter";
import { useMemo, useState } from "react";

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

export default function CommissionRuns() {
  const commissionAccess = useCommissionOperationAccess();
  const utils = trpc.useUtils();
  // FULL يفتح احتساب الفرع لمديره، لكنه لا يمنح اعتماد/إلغاء/حذف كشف الشركة.
  // سلطة الشركة = owner/admin أو مالية مركزية بلا فرع وممنوحة commissions=FULL.
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;
  const myUserId = Number(me.data?.id ?? 0);
  const hasFull = !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "commissions", "FULL", ["manager"]);
  const isCompanyAuthority = me.data?.role === "admin" || isOwner ||
    (me.data?.role === "accountant" && me.data?.branchId == null);
  const legacyCompute = hasFull && (isCompanyAuthority || (me.data?.role === "manager" && me.data?.branchId != null));
  const canCompute = commissionAccess.can("commissions.runs.compute", legacyCompute);
  const canRequestApproval = commissionAccess.can("commissions.runs.approve", legacyCompute);
  const canApproveCompany = hasFull && isCompanyAuthority;

  const branchesQ = trpc.branches.list.useQuery();
  const branchNameById = useMemo(
    () => new Map((branchesQ.data ?? []).map((b) => [Number(b.id), b.name])),
    [branchesQ.data],
  );
  const printVoucher = useSafeHrVoucherPrinter(
    (op) => commissionAccess.can(op, true),
    branchNameById,
  );

  const runsQ = commissionAccess.query("commissions.runs.list", trpc.commissions.runs.list.useQuery(undefined, { enabled: commissionAccess.can("commissions.runs.list") }));
  const runs = runsQ.data ?? [];
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const effectiveId = selectedId ?? (runs.length ? Number(runs[0].id) : null);
  const runQ = commissionAccess.query("commissions.runs.get", trpc.commissions.runs.get.useQuery({ id: effectiveId ?? 0 }, { enabled: commissionAccess.can("commissions.runs.get") && (effectiveId != null) }));
  const run = runQ.data ?? null;

  // طلبات الاعتماد الخاصة بالتشغيلة المختارة لعرض شارات اعتماد الفروع وإلغاء الطلب المعلّق
  const runRequestsQ = commissionAccess.query(
    "commissions.runs.approvalRequests",
    trpc.commissions.runs.approvalRequests.useQuery(
      { runId: effectiveId ?? undefined },
      { enabled: commissionAccess.can("commissions.runs.approvalRequests") && effectiveId != null },
    ),
  );
  const runRequests = runRequestsQ.data ?? [];

  const [computeOpen, setComputeOpen] = useState(false);
  const [disburseOpen, setDisburseOpen] = useState(false);
  const [reverseDisburseOpen, setReverseDisburseOpen] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState("");
  const [digitalHoldOpen, setDigitalHoldOpen] = useState(false);
  const [digitalHoldNote, setDigitalHoldNote] = useState("");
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
  const cancelPending = trpc.commissions.runs.cancelPendingRequest.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغي طلب الاعتماد المعلّق");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const reopenRun = trpc.commissions.runs.reopen.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `أُعيد فتح تشغيلة عمولات ${res.period} للمراجعة (نسخة #${res.version})`,
        res.requiresPayrollRegeneration
          ? "فُك ربطها من مسودة مسيّر الرواتب — أعد توليد المسيّر بعد الاعتماد الجديد."
          : res.cancelledClawbackAdvanceIds.length > 0
            ? `أُلغيت ${res.cancelledClawbackAdvanceIds.length} ذمة استرداد عكسي غير مستقطعة ذرّياً.`
            : undefined,
      );
      setReopenOpen(false);
      setReopenReason("");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const resolveDigitalHold = trpc.commissions.runs.resolveDigitalPayoutHold.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم توثيق مراجعة فروقات الكروت الرقمية وفك التعليق عن تشغيلة ${res.period} (${res.resolvedLineCount} سطر)`,
      );
      setDigitalHoldOpen(false);
      setDigitalHoldNote("");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const reverseDisburse = trpc.commissions.runs.reverseDisbursement.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم عكس صرف ${res.reversedCount} بند عمولة بإجمالي ${iqd(res.totalReversedAmount)} د.ع`,
      );
      setReverseDisburseOpen(false);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const digitalReviewQ = trpc.commissions.runs.reviewDigitalDifferences.useQuery(
    { period: run?.period ?? thisMonth() },
    { enabled: digitalHoldOpen && run != null && run.status === "approved" },
  );

  const lines = run?.lines ?? [];
  const isDraft = run?.status === "draft";
  const busy =
    compute.isPending ||
    approve.isPending ||
    remove.isPending ||
    cancelPending.isPending ||
    reopenRun.isPending ||
    resolveDigitalHold.isPending ||
    reverseDisburse.isPending;

  // تجميع أحدث حالة اعتماد لكل فرع (scopeBranchId != null)
  const branchApprovalBadges = useMemo(() => {
    const map = new Map<
      number,
      {
        branchId: number;
        branchName: string;
        status: "PENDING" | "APPROVED" | "REJECTED" | "STALE";
        requestId: number;
        requestedBy: number;
      }
    >();
    // runRequests مرتّبة بالأحدث أولاً (DESC)
    for (const req of runRequests) {
      if (req.scopeBranchId == null) continue;
      const bId = Number(req.scopeBranchId);
      if (map.has(bId)) continue;
      map.set(bId, {
        branchId: bId,
        branchName: branchNameById.get(bId) ?? `فرع #${bId}`,
        status: req.status,
        requestId: Number(req.id),
        requestedBy: Number(req.requestedBy),
      });
    }
    return Array.from(map.values()).sort((a, b) => a.branchId - b.branchId);
  }, [runRequests, branchNameById]);

  const myOrOwnerPendingRequests = useMemo(
    () =>
      runRequests.filter(
        (r) =>
          r.status === "PENDING" &&
          (isOwner || Number(r.requestedBy) === myUserId),
      ),
    [runRequests, isOwner, myUserId],
  );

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

  function printStatementA4(l: RunLine) {
    if (!run) return;
    printCommissionStatementV2(buildStatementData(run, l));
  }

  function printStatementThermal(l: RunLine) {
    if (!run) return;
    void printCommissionStatementThermal(buildStatementData(run, l));
  }

  function exportExcel() {
    if (!run) return;
    exportCommissionRunExcel(run, lines);
  }

  const columns: ColumnDef<RunLine, unknown>[] = [
    {
      id: "employee",
      header: "الموظف",
      accessorFn: (l) => l.employeeName,
      cell: ({ row }) => {
        const l = row.original;
        const detail = (l.detail ?? {}) as LineDetailShape;
        return (
          <div className="flex items-center gap-2.5">
            <EmpAvatar name={l.employeeName} color={l.colorTag} photoUrl={l.photoUrl} sizePx={32} />
            <div className="min-w-0">
              <div className="font-medium text-sm whitespace-nowrap">{l.employeeName}</div>
              <div className="max-w-[11rem] truncate text-2xs text-muted-foreground" title={l.planName ?? detail.planName ?? undefined}>
                {l.planName ?? detail.planName ?? "—"}
                {l.branchName ? ` · ${l.branchName}` : ""}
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
        const detail = (l.detail ?? {}) as LineDetailShape;
        if (l.achievementPct != null) return `${fmtAr(l.achievementPct)}%`;
        return detail.noTarget ? "بلا هدف" : "—";
      },
      meta: { align: "center" },
      cell: ({ row }) => {
        const l = row.original;
        const detail = (l.detail ?? {}) as LineDetailShape;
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
      header: "عمولة الفواتير / الحوافز",
      accessorFn: (l) => {
        const d = (l.detail ?? {}) as LineDetailShape;
        const sum = D(d.perInvoiceCommission ?? "0")
          .plus(D(d.activityBounties?.totalBounties ?? "0"))
          .plus(D(d.cashierBonus?.bonusAmount ?? "0"));
        return sum.gt(0) ? iqd(sum.toFixed(2)) : "—";
      },
      meta: { kind: "money" },
      cell: ({ row }) => {
        const d = (row.original.detail ?? {}) as LineDetailShape;
        const hasPerInv = D(d.perInvoiceCommission ?? "0").gt(0);
        const hasBounties = D(d.activityBounties?.totalBounties ?? "0").gt(0);
        const hasCashier = D(d.cashierBonus?.bonusAmount ?? "0").gt(0);
        const suspects = Number(d.splitSuspectCount ?? 0);
        return (
          <div className="space-y-0.5 text-xs">
            <span>{hasPerInv ? iqd(d.perInvoiceCommission) : hasBounties || hasCashier ? "—" : "—"}</span>
            {hasPerInv && d.eligibleInvoiceShareCount && (
              <div className="text-2xs text-muted-foreground tabular-nums">
                حصة: {Number(d.eligibleInvoiceShareCount).toFixed(2)}
              </div>
            )}
            {hasBounties && (
              <div className="text-2xs text-money-positive tabular-nums">
                حوافز: +{iqd(d.activityBounties!.totalBounties)}
              </div>
            )}
            {hasCashier && (
              <div className="text-2xs text-money-positive tabular-nums">
                درج: +{iqd(d.cashierBonus!.bonusAmount)}
              </div>
            )}
            {isOwner && suspects > 0 && (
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
        const d = (l.detail ?? {}) as LineDetailShape;
        return D(d.historicalClawback ?? "0").gt(0) ? `−${iqd(d.historicalClawback)}` : "—";
      },
      meta: { kind: "money" },
      cell: ({ row }) => {
        const d = (row.original.detail ?? {}) as LineDetailShape;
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
      cell: ({ row }) => (
        <span className={`font-bold ${D(row.original.commissionAmount).lt(0) ? "text-money-negative" : ""}`}>
          {iqd(row.original.commissionAmount)}
        </span>
      ),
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
      id: "payoutVoucher",
      header: "سند الصرف المستقل",
      accessorFn: (l) => l.standaloneReceipt?.voucherNumber ?? (run?.payrollRunId ? `مسيّر #${run.payrollRunId}` : "—"),
      cell: ({ row }) => {
        const rec = row.original.standaloneReceipt;
        if (!rec) {
          return (
            <span className="text-2xs text-muted-foreground whitespace-nowrap">
              {run?.payrollRunId != null
                ? `مسيّر #${run.payrollRunId}`
                : run?.status === "approved" && D(row.original.commissionAmount).gt(0)
                  ? "غير مصروف"
                  : "—"}
            </span>
          );
        }
        return (
          <div className="flex flex-col gap-0.5 text-2xs whitespace-nowrap">
            <span className="font-mono font-semibold text-money-positive" dir="ltr">
              {rec.voucherNumber ?? `#${rec.receiptId}`}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void printVoucher(rec.receiptId, null, "thermal")}
                className="text-primary hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                title="طباعة سند الصرف حراري 80مم"
              >
                <Receipt className="size-3" aria-hidden /> 80مم
              </button>
              <button
                type="button"
                onClick={() => void printVoucher(rec.receiptId, null, "a4")}
                className="text-muted-foreground hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                title="طباعة سند الصرف A4"
              >
                <Printer className="size-3" aria-hidden /> A4
              </button>
            </span>
          </div>
        );
      },
    },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: false },
      cell: ({ row }) => (
        <span className="whitespace-nowrap inline-flex items-center gap-2">
          <button
            type="button"
            onClick={() => printStatementThermal(row.original)}
            className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-0.5 cursor-pointer"
            title="طباعة كشف العمولة حراري 80مم"
          >
            <Receipt className="size-3.5" aria-hidden /> حراري 80مم
          </button>
          <button
            type="button"
            onClick={() => printStatementA4(row.original)}
            className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-0.5 cursor-pointer"
            title="طباعة كشف العمولة A4"
          >
            <Printer className="size-3.5" aria-hidden /> A4
          </button>
          <button
            type="button"
            onClick={() => setDetailLine(row.original)}
            className="text-xs text-muted-foreground font-medium hover:underline cursor-pointer"
          >
            تفاصيل
          </button>
        </span>
      ),
    },
  ];

  const canOwnerReopen =
    isOwner &&
    run != null &&
    run.status === "approved" &&
    run.linkedPayrollStatus !== "approved" &&
    run.linkedPayrollStatus !== "paid";
  const hasActiveStandaloneReceipts = (run?.standaloneDisbursedCount ?? 0) > 0;

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="احتساب العمولات الشهري"
        description="احتساب صافي مبيعات الشهر وتطبيق خطط العمولة تمهيداً لاعتمادها وصرفها في مسيّر الرواتب أو مستقلة."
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
          userId={myUserId}
          isOwner={isOwner}
          branchNameById={branchNameById}
          onChanged={refresh}
        />
      )}

      {/* تنبيه تعليق الكروت الرقمية (digitalPayoutHold) + زر المراجعة والفك للمالك */}
      {run?.digitalPayoutHold && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--sem-warn)]">
          <div className="flex items-start gap-2">
            <ShieldAlert className="size-4 shrink-0 mt-0.5" aria-hidden />
            <div>
              <p className="font-bold">
                تعليق كروت رقمية تاريخي (digitalPayoutHold) — {run.digitalPayoutHold.affectedEmployeeCount} موظف متأثر
              </p>
              <p className="text-2xs opacity-90">
                توجد حركة كروت رقمية ضمن لقطة الاحتساب القديمة دون إثبات سياسة الاستبعاد؛ يمنع ذلك الاعتماد أو التقاط الرواتب أو الصرف المستقل وإقفال الشهر حتى مراجعة المالك وتوثيق فك التعليق.
              </p>
            </div>
          </div>
          {isOwner && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setDigitalHoldNote("");
                setDigitalHoldOpen(true);
              }}
              disabled={busy}
            >
              <ShieldCheck className="size-4" aria-hidden /> مراجعة وفك التعليق
            </Button>
          )}
        </div>
      )}

      {/* تنبيه تعديل خطة عمولات بعد احتساب المسودة */}
      {run?.planUpdatedNeedsRecompute && isDraft && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3.5 py-2 text-xs text-[var(--sem-warn)]">
          <div className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            <span>
              <b>تنبيه:</b> تم تعديل خطة عمولات أو إسناد مرتبط بهذه المسوّدة بعد احتسابها — يُنصح بإعادة الاحتساب قبل إرسالها للاعتماد.
            </span>
          </div>
          {canCompute && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => compute.mutate({ period: run.period })}
            >
              <RotateCcw className="size-3.5" aria-hidden /> إعادة الاحتساب الآن
            </Button>
          )}
        </div>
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

      {/* شارات تقدّم اعتماد الفروع (scopeBranchId != null) + إلغاء الطلب المعلّق */}
      {run && (branchApprovalBadges.length > 0 || myOrOwnerPendingRequests.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/15 px-3 py-2 text-xs">
          {branchApprovalBadges.length > 0 && (
            <>
              <span className="font-semibold text-muted-foreground">تقدّم اعتماد الفروع:</span>
              {branchApprovalBadges.map((b) => {
                const badgeCls =
                  b.status === "APPROVED"
                    ? "badge-status-active"
                    : b.status === "PENDING"
                      ? "badge-stock-low"
                      : "badge-stock-out";
                const statusAr =
                  b.status === "APPROVED"
                    ? "معتمد"
                    : b.status === "PENDING"
                      ? "بانتظار المراجعة"
                      : b.status === "REJECTED"
                        ? "مرفوض"
                        : "ملغى/متقادم";
                return (
                  <span
                    key={b.branchId}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-2xs font-medium ${badgeCls}`}
                  >
                    {b.branchName}: {statusAr}
                  </span>
                );
              })}
            </>
          )}
          {myOrOwnerPendingRequests.map((req) => (
            <Button
              key={req.id}
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-2xs text-destructive"
              disabled={busy}
              onClick={async () => {
                const ok = await confirm({
                  variant: "warning",
                  title: `إلغاء طلب الاعتماد المعلّق #${req.id}`,
                  description: `هل تريد إلغاء طلب اعتماد ${req.scopeBranchId == null ? "الشركة" : branchNameById.get(Number(req.scopeBranchId)) ?? `الفرع #${req.scopeBranchId}`} المعلّق لعمولات ${run.period}؟`,
                  confirmText: "إلغاء الطلب",
                });
                if (ok) cancelPending.mutate({ id: Number(req.id) });
              }}
            >
              <Ban className="size-3 me-1" aria-hidden />
              إلغاء الطلب المعلّق #{req.id}
            </Button>
          ))}
        </div>
      )}

      {run && (
        <div className="flex items-center gap-2 flex-wrap">
          <StatusBadge status={run.status} />
          <span className="text-sm text-muted-foreground">
            عمولات {run.period} — {run.employeeCount} موظف (ن{run.version})
          </span>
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
          {run.status === "approved" &&
            run.payrollRunId == null &&
            !run.standaloneDisbursed &&
            hasActiveStandaloneReceipts && (
              <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium badge-stock-low">
                صُرفت جزئياً ({run.standaloneDisbursedCount}/{run.positiveLineCount})
              </span>
            )}
          <div className="flex-1" />
          {run.status === "approved" &&
            run.payrollRunId == null &&
            !run.standaloneDisbursed &&
            (run.positiveLineCount ?? 0) > (run.standaloneDisbursedCount ?? 0) &&
            canApproveCompany && (
              <Button size="sm" onClick={() => setDisburseOpen(true)} disabled={busy}>
                <Wallet className="size-4" /> صرف العمولات مستقلاً
              </Button>
            )}
          {isOwner && run.status === "approved" && hasActiveStandaloneReceipts && (
            <Button
              size="sm"
              variant="outline"
              className="text-destructive"
              onClick={() => setReverseDisburseOpen(true)}
              disabled={busy}
            >
              <Undo2 className="size-4" /> عكس الصرف المستقل
            </Button>
          )}
          {canOwnerReopen && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || hasActiveStandaloneReceipts}
              title={
                hasActiveStandaloneReceipts
                  ? "اعكس الصرف المستقل أولاً قبل إعادة فتح التشغيلة"
                  : "إعادة فتح التشغيلة المعتمدة إلى مسوّدة للمراجعة"
              }
              onClick={() => {
                setReopenReason("");
                setReopenOpen(true);
              }}
            >
              <Unlock className="size-4" /> إعادة فتح للمراجعة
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
                  const immediateOwnerCompanyApproval = canApproveCompany && isOwner;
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
                  ? isOwner
                    ? "اعتماد كشف الشركة"
                    : "طلب اعتماد الشركة"
                  : "طلب اعتماد الفرع"}
              </Button>
              {canApproveCompany && (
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

      {/* حوارات دورة الحياة والتفاصيل المستخرجة */}
      <ComputeRunDialog
        open={computeOpen}
        onOpenChange={setComputeOpen}
        period={computePeriod}
        onPeriodChange={setComputePeriod}
        canCompute={canCompute}
        isPending={compute.isPending}
        onSubmit={() => compute.mutate({ period: computePeriod })}
      />

      <CommissionDisburseDialog
        open={disburseOpen}
        onOpenChange={setDisburseOpen}
        run={run}
        isOwner={isOwner}
        defaultBranchId={me.data?.branchId ?? null}
        onDisbursed={refresh}
      />

      <CommissionReverseDisburseDialog
        open={reverseDisburseOpen}
        onOpenChange={setReverseDisburseOpen}
        run={run}
        isOwner={isOwner}
        defaultBranchId={me.data?.branchId ?? null}
        isPending={reverseDisburse.isPending}
        onSubmit={(payload) => reverseDisburse.mutate(payload)}
      />

      <ReopenRunDialog
        open={reopenOpen}
        onOpenChange={setReopenOpen}
        run={run}
        reason={reopenReason}
        onReasonChange={setReopenReason}
        isPending={reopenRun.isPending}
        onSubmit={() => {
          if (!run) return;
          reopenRun.mutate({ id: Number(run.id), reason: reopenReason.trim() });
        }}
      />

      <DigitalPayoutHoldDialog
        open={digitalHoldOpen}
        onOpenChange={setDigitalHoldOpen}
        run={run}
        note={digitalHoldNote}
        onNoteChange={setDigitalHoldNote}
        isPending={resolveDigitalHold.isPending}
        reviewData={digitalReviewQ.data}
        reviewLoading={digitalReviewQ.isLoading}
        reviewErrorMessage={digitalReviewQ.isError ? digitalReviewQ.error.message : null}
        onSubmit={() => {
          if (!run) return;
          resolveDigitalHold.mutate({ runId: Number(run.id), note: digitalHoldNote.trim() });
        }}
      />

      <RunLineDetailDialog
        run={run}
        detailLine={detailLine}
        onClose={() => setDetailLine(null)}
        onPrintThermal={printStatementThermal}
        onPrintA4={printStatementA4}
      />
    </div>
  );
}

function CommissionApprovalQueue({
  userId,
  isOwner,
  branchNameById,
  onChanged,
}: {
  userId: number;
  isOwner: boolean;
  branchNameById: Map<number, string>;
  onChanged: () => Promise<void>;
}) {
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
  const cancelReq = trpc.commissions.runs.cancelPendingRequest.useMutation({
    onSuccess: async () => { notify.ok("أُلغي طلب الاعتماد المعلّق"); await onChanged(); },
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
              const canCancel = isOwner || Number(row.requestedBy) === userId;
              const reason = rejectReasons[Number(row.id)] ?? "";
              const payload = (row.payload ?? {}) as { totalCommission?: string; employeeCount?: number };
              const scopeLabel =
                row.scopeBranchId == null
                  ? "الشركة"
                  : branchNameById.get(Number(row.scopeBranchId)) ?? `الفرع #${row.scopeBranchId}`;
              return (
                <article key={row.id} className="rounded-lg border p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-bold">#{row.id} — عمولات {row.period} — {scopeLabel}</p>
                      <p className="text-xs text-muted-foreground">{payload.employeeCount ?? 0} موظف · {iqd(payload.totalCommission ?? "0")} د.ع · الطالب: {row.requesterName}</p>
                      <p className="mt-1 text-sm">{row.reason}</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {own && <span className="rounded-full border px-2 py-0.5 text-xs">طلبك — يلزم مراجع آخر</span>}
                      {canCancel && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-xs text-destructive"
                          disabled={cancelReq.isPending || approve.isPending || reject.isPending}
                          onClick={async () => {
                            const ok = await confirm({
                              variant: "warning",
                              title: `إلغاء الطلب المعلّق #${row.id}`,
                              description: "سيُغلق الطلب المعلّق ويُفكّ القفل عن المسوّدة لتعديلها أو إعادة إرسالها.",
                              confirmText: "إلغاء الطلب",
                            });
                            if (ok) cancelReq.mutate({ id: Number(row.id) });
                          }}
                        >
                          <Ban className="size-3.5" aria-hidden /> إلغاء الطلب
                        </Button>
                      )}
                    </div>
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
