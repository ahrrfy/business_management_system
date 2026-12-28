import { paymentMethodTerm } from "@shared/terms";
/* ============================================================================
 * شاشة الرواتب — وحدة الموارد البشرية (client/src/pages/Payroll.tsx)
 * مسيّر شهري بثلاث حالات (مسوّدة → معتمد → مدفوع). مُركَّب على trpc.payroll.
 *
 * المكوّنات: مؤشّرات (الإجمالي/الإضافي/الاستقطاع/الصافي) + اختيار المسيّر (أو الأحدث) +
 * جدول البنود (الموظف/نوع الأجر/الأساسي أو الساعات/البدلات/الإضافي/الاستقطاع/الصافي/الحالة +
 * زر القسيمة + تحرير الإضافي/الاستقطاع أثناء المسوّدة + بحث/فلترة محلية + تصدير Excel) +
 * أزرار توليد/اعتماد/دفع/إلغاء حسب الحالة.
 * كل المبالغ تُعرَض عبر iqd() (الخادم هو المرجع الحسابي).
 * ========================================================================== */
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { AppSelect } from "@/components/ui/AppSelect";
import { PayrollAccrualOperations, PayrollRemittanceRequestPanel } from "@/components/hr/PayrollAccrualOperations";
import { PayrollPaymentDialog } from "@/components/hr/PayrollPaymentDialog";
import { PayrollHistoricalResolutionBar } from "@/components/hr/PayrollHistoricalResolutionBar";
import { BiometricReadinessBanner } from "@/components/payroll/BiometricReadinessBanner";
import { HistoricalAttendanceAttestation } from "@/components/payroll/HistoricalAttendanceAttestation";
import { PayrollPreflightBanner } from "@/components/payroll/PayrollPreflightBanner";
import { PayrollCarryoverShortfallDialog } from "@/components/payroll/PayrollCarryoverShortfallDialog";
import { PayrollEditItemDialog, PayrollSlipPreviewDialog } from "@/components/payroll/PayrollEditItemDialog";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Label } from "@/components/ui/label";
import { confirm, confirmDelete } from "@/lib/confirm";
import { exportRows } from "@/lib/export";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D, round2 } from "@/lib/money";
import { PAY_TYPES, payTypeLabel, payrollItemNeedsAttention } from "@shared/hr";
import { printPayslip, printBatchPayslips, type PrintablePayslipInput } from "@/lib/printing/printPayslip";
import { printPayrollSignatureSheet } from "@/lib/printing/printHrDecisionAndPayrollSheet";
import { payrollStatusLabel as accrualStatusLabel, toExcelMoney } from "@/lib/payrollAccrual";
import type { PayrollPenaltyProjection } from "@/lib/payrollPayslipBreakdown";
import { AlarmClock, Banknote, Check, FileSpreadsheet, FileText, Minus, Plus, Printer, ShieldCheck, TriangleAlert, Wallet, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "wouter";


const STATUS_CLS: Record<string, string> = {
  draft: "badge-stock-low",
  approved: "badge-status-pending",
  paid: "badge-status-active",
  cancelled: "badge-status-cancelled",
};

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${STATUS_CLS[status] ?? "bg-muted text-muted-foreground"}`}>
      {accrualStatusLabel(status)}
    </span>
  );
}

function StatCard({ label, value, sub, accent, icon }: { label: string; value: string; sub?: string; accent?: string; icon: React.ReactNode }) {
  return (
    <Card className="py-1 gap-0">
      <CardContent className="px-2.5 py-0">
        <div className="flex items-center justify-between gap-1">
          <div className="text-muted-foreground text-2xs font-semibold truncate">{label}</div>
          <span style={{ color: accent }}>{icon}</span>
        </div>
        <div className="text-sm font-bold tabular-nums leading-tight" dir="ltr" style={{ color: accent }}>{value}</div>
        {sub && <div className="text-muted-foreground text-2xs leading-tight">{sub}</div>}
      </CardContent>
    </Card>
  );
}

/** الشهر الحالي بصيغة YYYY-MM (افتراضي حقل توليد مسيّر جديد). */
const thisMonth = () => {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Baghdad", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  return `${year}-${month}`;
};



function paymentYmd(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

type RunItem = NonNullable<ReturnType<typeof useRunQuery>["data"]>["items"][number];
const penaltyProjection = (item: RunItem): RunItem & PayrollPenaltyProjection => item;

function useRunQuery(id: number | null, enabled: boolean) {
  return trpc.payroll.get.useQuery({ id: id ?? 0 }, { enabled: enabled && id != null && Number.isFinite(id) });
}

type CommissionReadiness = RouterOutputs["payroll"]["commissionReadiness"];

/**
 * يحوّل جاهزية العمولة الخام إلى نصٍّ يخبر المستخدم بالخطوة التالية فعلاً — بدل رسالة
 * الخادم الكثيفة التي كانت تظهر توستاً عابراً (٦ث) عند فشل «اعتماد الاستحقاق» فقط، بلا
 * زرّ ولا توضيح أنّ الاعتماد يلزمه حسابٌ آخر غير من احتسب الكشف أو طلب اعتماده (فصل مهام).
 */
function describeCommissionBlock(
  r: CommissionReadiness,
  period: string,
  myUserId: number,
  isOwner = false,
): { title: string; body: string; selfBlocked: boolean } {
  if (r.digitalPayoutHold) {
    return {
      title: `صرف عمولات ${period} القديمة متوقف للمراجعة`,
      body: "توجد حركة كروت رقمية ضمن لقطة الاحتساب السابقة. اطلب من المالك تسوية الاستحقاق التاريخي صراحةً؛ تبقى المبالغ والاعتمادات محفوظة، ولا تعالج الحالة بإعادة توليد الرواتب أو إعادة احتساب المعتمد بخطة حالية.",
      selfBlocked: false,
    };
  }
  if (r.status === "approved") {
    return {
      title: `عمولات ${period} معتمدة لكن غير مُلتقطة في هذا المسيّر`,
      body: "احذف هذه المسوّدة وأعد توليدها من زر «توليد مسيّر» كي يُدرَج بند «عمولة» تلقائياً لكل موظف.",
      selfBlocked: false,
    };
  }
  if (r.status === "draft") {
    if (!r.pendingCompanyRequest) {
      return {
        title: `كشف عمولات ${period} مسوّدة — لم يُطلب اعتمادها بعد`,
        body: `${r.eligibleEmployeeCount} موظف على خطة عمولة فعالة هذا الشهر. من تبويب «العمولات والأهداف» (قسم «احتساب وتشغيل العمولات») اطلب اعتماد الشركة، ثم عُد هنا وأعد توليد المسيّر بعد اعتماده.`,
        selfBlocked: false,
      };
    }
    const self = !isOwner && (r.pendingCompanyRequest.requestedBy === myUserId || r.runCreatedBy === myUserId);
    return {
      title: `طلب اعتماد عمولات ${period} بانتظار المراجعة`,
      body: self
        ? "أنت من احتسب الكشف أو طلبت اعتماده — لا يمكنك اعتماد طلبك بنفسك (فصل مهام مقصود). يلزم اعتماده من حساب آخر بصلاحية الشركة (مالك آخر أو مدير عام) من تبويب «العمولات والأهداف» (قسم «احتساب وتشغيل العمولات» ← طلبات اعتماد العمولات)، ثم أعد توليد هذا المسيّر."
        : `بانتظار مراجعة ${r.pendingCompanyRequest.requesterName}. بعد اعتماده أعد توليد هذا المسيّر ليلتقط العمولة.`,
      selfBlocked: self,
    };
  }
  return {
    title: `لم يُحتسب كشف عمولات ${period} بعد`,
    body: `${r.eligibleEmployeeCount} موظف على خطة عمولة فعالة هذا الشهر بلا كشف عمولات. احتسبه من تبويب «العمولات والأهداف» عبر زر «احتساب وتشغيل العمولات» أولاً.`,
    selfBlocked: false,
  };
}

export default function Payroll() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const ownerAccess = me.data?.isOwner === true;
  const runsQ = trpc.payroll.list.useQuery(undefined, { enabled: ownerAccess });
  const runs = runsQ.data ?? [];
  const [selectedId, setSelectedId] = useState<number | null>(null);

  // المسيّر المعروض: المُختار صراحةً، أو الأحدث (أول عنصر — مرتّب بالأحدث).
  const effectiveId = selectedId ?? (runs.length ? Number(runs[0].id) : null);
  const runQ = useRunQuery(effectiveId, ownerAccess);
  const run = runQ.data ?? null;

  const [slip, setSlip] = useState<RunItem | null>(null);
  const [editItem, setEditItem] = useState<RunItem | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const [genPeriod, setGenPeriod] = useState(thisMonth());
  const [staleAttendanceErr, setStaleAttendanceErr] = useState<string | null>(null);
  const [allowStaleAttendance, setAllowStaleAttendance] = useState(false);
  const [staleAttendanceReason, setStaleAttendanceReason] = useState("");
  const [payOpen, setPayOpen] = useState(false);
  const [carryoverOpen, setCarryoverOpen] = useState(false);
  const [carryoverAllowUnapproved, setCarryoverAllowUnapproved] = useState(false);
  const [zeroExemptConfirmation, setZeroExemptConfirmation] = useState<{
    runId: number | null;
    ids: number[];
  }>({ runId: null, ids: [] });
  const activeRunId = run?.id ? Number(run.id) : null;
  const confirmedZeroExemptIds =
    zeroExemptConfirmation.runId === activeRunId ? zeroExemptConfirmation.ids : [];
  const toggleZeroExemptEmployee = (employeeId: number, checked: boolean) => {
    setZeroExemptConfirmation((prev) => {
      const base = prev.runId === activeRunId ? prev.ids : [];
      const next = checked
        ? base.includes(employeeId)
          ? base
          : [...base, employeeId]
        : base.filter((id) => id !== employeeId);
      return { runId: activeRunId, ids: next };
    });
  };

  const refresh = async () => {
    await Promise.all([
      utils.payroll.list.invalidate(),
      utils.payroll.get.invalidate(),
      utils.payroll.preflightReadiness.invalidate(),
    ]);
  };

  const generate = trpc.payroll.generate.useMutation({
    onSuccess: async (r) => {
      /*
       * الموسومون بيومٍ مفتوح (دخولٌ بلا انصراف): لا يُستبعد أحد — بندُه يُنشأ بساعاته
       * المؤكَّدة وحدها — لكنّ الوسم يجب أن **يُرى** فوراً وإلّا اعتُمد نقصٌ صامت. التنبيه
       * هنا لحظيّ، ولوحةُ الانتباه أدناه أثرُه الدائم (تُشتقّ من ملاحظات البنود).
       */
      const openCount = r?.attendanceFlagged?.length ?? 0;
      const unmappedCount = (r as { unmappedPunchesCount?: number })?.unmappedPunchesCount ?? 0;
      const readinessWarnings = (r as {
        readinessWarnings?: {
          pendingLoanRequests?: unknown[];
          pendingAdvanceReceipts?: unknown[];
          pendingTerminations?: unknown[];
          zeroAttendanceExemptEmployees?: unknown[];
        };
      })?.readinessWarnings;
      const pendingAdvanceCount =
        (readinessWarnings?.pendingLoanRequests?.length ?? 0) +
        (readinessWarnings?.pendingAdvanceReceipts?.length ?? 0);
      if (openCount > 0 || unmappedCount > 0 || pendingAdvanceCount > 0) {
        const details: string[] = [];
        if (openCount > 0) details.push(`${openCount} موظف بأيام بلا انصراف`);
        if (unmappedCount > 0) details.push(`${unmappedCount} بصمة غير مربوطة بموظف`);
        if (pendingAdvanceCount > 0) details.push(`${pendingAdvanceCount} طلب/سند سلفة غير مصروف`);
        notify.warn(
          `تم توليد مسوّدة المسيّر — ${details.join(" و ")}`,
          "يُرجى مراجعة الحضور والسلف وتأكيد الجاهزية قبل اعتماد الاستحقاق.",
        );
      } else {
        notify.ok("تم توليد مسوّدة المسيّر — راجع البنود والسلف قبل الاعتماد");
      }
      setGenOpen(false);
      setStaleAttendanceErr(null);
      setAllowStaleAttendance(false);
      setStaleAttendanceReason("");
      if (r?.id) setSelectedId(Number(r.id));
      await refresh();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : String(e ?? "");
      if (msg.includes("STALE_ATTENDANCE_SYNC_FAILED")) {
        setStaleAttendanceErr(msg);
      }
      notify.err(e);
    },
  });
  const approve = trpc.payroll.approve.useMutation({
    onSuccess: async () => { notify.ok("تم اعتماد المسيّر"); await refresh(); },
    onError: (e) => notify.err(e),
  });
  const cancel = trpc.payroll.cancel.useMutation({
    onSuccess: async (r) => {
      notify.ok(r.status === "deleted" ? "تم حذف المسوّدة" : r.status === "draft" ? "أُعيد المسيّر إلى مسوّدة" : "تم عكس الدفع وإعادة المسيّر إلى معتمد");
      if (r.status === "deleted") setSelectedId(null);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const updateItemM = trpc.payroll.updateItem.useMutation({
    onSuccess: async () => { notify.ok("تم تحديث البند"); setEditItem(null); await refresh(); },
    onError: (e) => notify.err(e),
  });

  const items = run?.items ?? [];
  const isDraft = run?.status === "draft";
  const isApproved = run?.status === "approved";
  const isPaid = run?.status === "paid";
  const busy = generate.isPending || approve.isPending || cancel.isPending;
  // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — مالكٌ نشط يعتمد استحقاقه بنفسه.
  const isOwner = me.data?.isOwner === true;
  // جاهزية العمولة — استباقية بدل انتظار فشل «اعتماد الاستحقاق». راجع describeCommissionBlock أعلاه.
  const commissionReadinessQ = trpc.payroll.commissionReadiness.useQuery(
    { period: run?.period ?? "" },
    { enabled: ownerAccess && !!run?.period },
  );
  const commissionReadiness = commissionReadinessQ.data ?? null;
  const commissionUncaptured = commissionReadiness?.status === "approved" && commissionReadiness.capturedPayrollRunId == null && !commissionReadiness.standaloneDisbursed;
  const isCommissionDeferredRun = String(run?.notes ?? "").includes("[COMMISSIONS_DEFERRED_BY_OWNER]");
  const commissionBlocking = !!run && !isPaid && !!commissionReadiness && !isCommissionDeferredRun && (
    !!commissionReadiness.digitalPayoutHold || (isDraft && (!commissionReadiness.ready || commissionUncaptured))
  );
  const commissionBlock = commissionBlocking && run
    ? describeCommissionBlock(commissionReadiness!, run.period, Number(me.data?.id ?? 0), ownerAccess)
    : null;
  const preflightQ = trpc.payroll.preflightReadiness.useQuery(
    { period: run?.period ?? "" },
    { enabled: ownerAccess && isDraft && !!run?.period },
  );
  const pendingAdvancePreflightCount =
    (preflightQ.data?.pendingLoanRequests.length ?? 0) +
    (preflightQ.data?.pendingAdvanceReceipts.length ?? 0);
  const pendingTerminationCount = preflightQ.data?.pendingTerminations.length ?? 0;
  const terminatedInDraftCount =
    preflightQ.data?.terminatedInDraftEmployees?.length ?? 0;
  const preflightPendingCount =
    pendingAdvancePreflightCount +
    pendingTerminationCount +
    terminatedInDraftCount;
  const reopenedDraftNeedsRegen = isDraft && String(run?.notes ?? "").includes("[REOPENED_DRAFT_NEEDS_REGENERATE]");
  const advancePreflightBlocking = isDraft && (reopenedDraftNeedsRegen || preflightQ.isLoading || preflightQ.isError || preflightPendingCount > 0);
  const advancePreflightTitle = reopenedDraftNeedsRegen
    ? "عدّلت بيانات الحضور أو الإجازات بعد فتح المسودة — اضغط «إعادة احتساب المسودة» أولاً"
    : preflightQ.isLoading
    ? "جارٍ فحص جاهزية المسيّر قبل اعتماد الاستحقاق"
    : preflightQ.isError
      ? "تعذّر فحص جاهزية المسيّر — أعد المحاولة قبل اعتماد الاستحقاق"
      : terminatedInDraftCount > 0
        ? "توجد أسماء منتهية خدمتهم داخل مسودة المسيّر — احذف المسودة وأعد التوليد أولاً"
        : pendingTerminationCount > 0
          ? "توجد إجراءات إنهاء خدمة معلّقة — أكملها من شاشة الترقيات وإنهاء الخدمة أولاً"
          : "توجد طلبات أو سندات سلف غير مصروفة/معلقة لهذا الشهر — قم بصرفها أو إلغائها أولاً";
  const activeRevisionSalaryObligations = (run?.obligations ?? []).filter(
    (obligation) =>
      obligation.kind === "SALARY_NET" &&
      Number(obligation.revisionNo) === Number(run?.revisionNo ?? -1) &&
      obligation.status !== "REVERSED",
  );
  const settledSalaryObligationCount = activeRevisionSalaryObligations.filter(
    (obligation) => obligation.status === "SETTLED" && D(obligation.remainingAmount).isZero(),
  ).length;
  const openSalaryObligations = activeRevisionSalaryObligations.filter((obligation) =>
    (obligation.status === "OPEN" || obligation.status === "PARTIAL") &&
    D(obligation.remainingAmount).gt(0),
  );
  const isPartiallyPaidRun =
    settledSalaryObligationCount > 0 &&
    settledSalaryObligationCount < activeRevisionSalaryObligations.length;
  const uncoveredSalaryAdvances = run?.uncoveredSalaryAdvances ?? [];
  let openSalaryTotal = D(0);
  for (const obligation of openSalaryObligations) {
    openSalaryTotal = openSalaryTotal.plus(D(obligation.remainingAmount));
  }
  const openSalaryAmount = round2(openSalaryTotal).toFixed(2);
  const canPayOpenSalary = isApproved || (isPaid && D(openSalaryAmount).gt(0));

  // اسم فرع كل موظف — payroll.get لا يحمل الفرع، فنشتقّه من قائمة الموظفين (نفس بوّابة hr/READ)
  // لتمريره لقسيمة الراتب المطبوعة (كان يُطبع «—» دائماً بسبب branchName: null الثابتة).
  const employeesQ = trpc.employees.list.useQuery({ includeInactive: true, limit: 200 }, { enabled: ownerAccess });
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: ownerAccess });
  const legalSettingsQ = trpc.payroll.legalSettings.useQuery(undefined, { enabled: ownerAccess });
  const empBranch = useMemo(
    () => new Map((employeesQ.data?.rows ?? []).map((e) => [Number(e.id), e.branchName ?? null])),
    [employeesQ.data],
  );
  const branchName = useMemo(
    () => new Map((branchesQ.data ?? []).map((branch) => [Number(branch.id), branch.name])),
    [branchesQ.data],
  );
  const activePaymentByEmployee = useMemo(() => {
    const result = new Map<number, NonNullable<typeof run>["employeePaymentSnapshots"][number]>();
    for (const payment of run?.employeePaymentSnapshots ?? []) {
      if (!payment.active || Number(payment.revisionNo) !== Number(run?.revisionNo) || payment.employeeId == null) continue;
      const employeeId = Number(payment.employeeId);
      const previous = result.get(employeeId);
      if (!previous || Number(payment.eventId) > Number(previous.eventId)) result.set(employeeId, payment);
    }
    return result;
  }, [run]);
  const itemStatusLabel = (item: RunItem): string => {
    if (item.isReversed) return "معكوس";
    if (item.payslip?.statusKey === "settled_zero_net") {
      return item.payslip.statusLabel;
    }
    const payment = activePaymentByEmployee.get(Number(item.employeeId)) ?? null;
    if (payment) {
      return D(payment.amount).isZero() ? "تسوية تقريب بلا صرف نقدي" : "مدفوع";
    }
    if (D(item.net).isZero() && (run?.status === "approved" || run?.status === "paid")) {
      return "مسدد بلا حركة نقدية";
    }
    return run?.status === "draft" ? "مسوّدة" : "مستحق غير مدفوع";
  };

  // بحث/فلترة محلية في جدول البنود (اسم الموظف / نوع الأجر) — البيانات كلها محمَّلة مع المسيّر.
  const [itemQ, setItemQ] = useState("");
  const [payTypeF, setPayTypeF] = useState("");
  const visibleItems = useMemo(() => {
    const q = itemQ.trim();
    return items.filter((p) => {
      if (q && !p.employeeName.includes(q)) return false;
      if (payTypeF && p.payType !== payTypeF) return false;
      return true;
    });
  }, [items, itemQ, payTypeF]);
  const activeVisibleItems = useMemo(
    () => visibleItems.filter((p) => !p.isReversed),
    [visibleItems],
  );
  const itemsFiltered = Boolean(itemQ.trim() || payTypeF);

  const itemsEmptyMessage =
    runs.length === 0
      ? "لا مسيّرات بعد. ولّد مسيّراً شهرياً للبدء."
      : items.length === 0
        ? "لا بنود في هذا المسيّر."
        : "لا بنود مطابقة للبحث/الفلتر.";

  const attentionItems = useMemo(
    () => items.filter((p) => !p.isReversed && payrollItemNeedsAttention(p.note)),
    [items],
  );

  /** تصدير بنود المسيّر الفعالة المعروضة (بعد استبعاد المعكوسة) إلى Excel. */
  const onExportItems = () => {
    if (!run || activeVisibleItems.length === 0) return;
    exportRows(activeVisibleItems, {
      filename: `مسير-الرواتب-${run.period}`,
      title: `مسيّر رواتب ${run.period} — ${accrualStatusLabel(run.status)}`,
      columns: [
        { key: "employeeName", header: "الموظف" },
        { key: "branch", header: "لقطة الفرع", map: (p) => p.branchIdSnapshot ? (branchName.get(Number(p.branchIdSnapshot)) ?? `فرع #${p.branchIdSnapshot}`) : "عام للشركة" },
        { key: "revisionNo", header: "المراجعة", map: (p) => Number(p.revisionNo) },
        { key: "position", header: "المنصب", map: (p) => p.position ?? "" },
        { key: "department", header: "القسم", map: (p) => p.department ?? "" },
        { key: "payType", header: "نوع الأجر", map: (p) => payTypeLabel(p.payType) },
        {
          key: "base",
          header: "الأساسي / أجر الساعات",
          money: true,
          map: (p) => (p.payType === "monthly" ? toExcelMoney(round2(D(p.gross).minus(D(p.allowances))).toFixed(2)) : toExcelMoney(p.gross)),
        },
        { key: "hours", header: "الساعات", map: (p) => (p.payType === "hourly" ? (p.hours ?? "0") : "") },
        { key: "allowances", header: "البدلات", money: true, map: (p) => (p.payType === "monthly" ? toExcelMoney(p.allowances) : null) },
        { key: "spotBonus", header: "مكافأة الشهر", money: true, map: (p) => toExcelMoney(p.payslip?.spotBonusAmount ?? p.spotBonus ?? "0") },
        { key: "leaveEncashment", header: "تعويض الإجازات", money: true, map: (p) => toExcelMoney(p.payslip?.leaveEncashmentAmount ?? p.leaveEncashment ?? "0") },
        { key: "overtime", header: "الإضافي", money: true, map: (p) => toExcelMoney(p.overtime) },
        { key: "commission", header: "العمولة", money: true, map: (p) => toExcelMoney(p.commission) },
        { key: "wageReduction", header: "تخفيض الأجر (غياب/إيقاف/يدوي)", money: true, map: (p) => toExcelMoney(p.wageReduction) },
        { key: "deductions", header: "إجمالي الاستقطاع", money: true, map: (p) => toExcelMoney(p.deductions) },
        { key: "advanceDeduction", header: "منه سلفة وأقساط", money: true, map: (p) => toExcelMoney(p.advanceDeduction) },
        { key: "penaltyDeduction", header: "منه عقوبات انضباطية", money: true, map: (p) => penaltyProjection(p).penaltyDeduction == null ? null : toExcelMoney(penaltyProjection(p).penaltyDeduction!) },
        { key: "incomeTax", header: "منه ضريبة دخل", money: true, map: (p) => toExcelMoney(p.incomeTax) },
        { key: "socialSecurityEmployee", header: "ضمان الموظف", money: true, map: (p) => toExcelMoney(p.socialSecurityEmployee) },
        { key: "net", header: "الصافي المستحق", money: true, map: (p) => toExcelMoney(p.net) },
        { key: "actualPaid", header: "المبلغ المدفوع فعلياً", money: true, map: (p) => { const pay = activePaymentByEmployee.get(Number(p.employeeId)); return p.payslip?.paidAt ? toExcelMoney(p.payslip.netPaidAmount) : pay ? toExcelMoney(pay.amount) : null; } },
        { key: "roundingDiff", header: "فرق تقريب 250 د.ع", money: true, map: (p) => { const pay = activePaymentByEmployee.get(Number(p.employeeId)); return p.payslip?.paidAt ? toExcelMoney(p.payslip.cashRoundingDiff) : pay?.signedDifference != null ? toExcelMoney(pay.signedDifference) : null; } },
        { key: "paymentMethod", header: "طريقة الصرف", map: (p) => { const pay = activePaymentByEmployee.get(Number(p.employeeId)); const m = p.payslip?.paymentMethod ?? pay?.paymentMethod; return m ? (paymentMethodTerm(m)?.prose ?? m) : ""; } },
        { key: "receiptNumber", header: "مرجع / رقم الإيصال", map: (p) => { const pay = activePaymentByEmployee.get(Number(p.employeeId)); return p.payslip?.paymentReference ?? (pay?.receiptId != null ? `REC-${pay.receiptId}` : ""); } },
        { key: "itemStatus", header: "حالة البند", map: (p) => p.payslip?.statusLabel ?? itemStatusLabel(p) },
        { key: "note", header: "ملاحظة", map: (p) => p.note ?? "" },
      ],
    });
  };

  /** تجهيز بيانات قسيمة الراتب لبند موظف محدد لعرضها أو طباعتها عبر PayslipDto الموحد. */
  const getPayslipData = (item: RunItem): PrintablePayslipInput | null => {
    if (!run || item.isReversed) return null;
    if (item.payslip) return item.payslip;
    const payment = activePaymentByEmployee.get(Number(item.employeeId)) ?? null;
    return {
      runId: run.id,
      period: run.period,
      statusLabel: itemStatusLabel(item),
      employeeName: item.employeeName,
      employeeId: Number(item.employeeId),
      position: item.position,
      department: item.department,
      branchName: item.branchIdSnapshot ? (branchName.get(Number(item.branchIdSnapshot)) ?? `فرع #${item.branchIdSnapshot}`) : (empBranch.get(Number(item.employeeId)) ?? null),
      revisionNo: Number(item.revisionNo),
      accrualDate: run.accrualDate,
      payTypeLabel: payTypeLabel(item.payType),
      baseSalary: item.payType === "monthly" ? round2(D(item.gross).minus(D(item.allowances))).toFixed(2) : null,
      allowances: item.allowances,
      hours: item.hours,
      gross: item.gross,
      overtime: item.overtime,
      commission: item.commission,
      deductions: item.deductions,
      advanceDeduction: item.advanceDeduction,
      penaltyDeduction: penaltyProjection(item).penaltyDeduction,
      socialSecurityEmployee: item.socialSecurityEmployee,
      incomeTax: item.incomeTax,
      net: item.net,
      note: item.note,
      paidAt: paymentYmd(payment?.paymentDate),
      paidAmount: payment?.amount ?? null,
      entitlementSettled: payment?.entitlementSettled ?? null,
      signedDifference: payment?.signedDifference ?? null,
      settlementClassification: payment?.classification ?? null,
      settlementEventId: payment?.eventId ?? null,
      settlementEvidenceVersion: payment?.evidenceVersion ?? null,
      paymentMethod: payment ? (paymentMethodTerm(payment.paymentMethod)?.prose ?? payment.paymentMethod) : null,
      paymentReference: payment?.referenceNumber ?? null,
      receiptId: payment?.receiptId ?? null,
    };
  };

  /** تصدير وتحميل كافة قسائم الرواتب للموظفين الفعالين المعروضين في ملف PDF موحد. */
  const onExportAllPayslips = () => {
    if (!run || activeVisibleItems.length === 0) return;
    const slips = activeVisibleItems
      .map(getPayslipData)
      .filter((s): s is PrintablePayslipInput => s !== null);
    if (!slips.length) return;
    const ok = printBatchPayslips(slips, {
      period: run.period,
      title: `قسائم رواتب ${run.period} — ${slips.length} موظف`,
    });
    if (!ok) {
      notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة في متصفّحك وأعد المحاولة.");
    }
  };

  const onPrintSignatureSheet = () => {
    if (!run || activeVisibleItems.length === 0) return;
    printPayrollSignatureSheet({
      runId: Number(run.id),
      period: run.period,
      statusLabel: accrualStatusLabel(run.status),
      branchLabel: run.branchId ? (branchName.get(Number(run.branchId)) ?? `فرع #${run.branchId}`) : "كل الفروع",
      items: activeVisibleItems.map((it) => {
        const dto = it.payslip;
        const pay = activePaymentByEmployee.get(Number(it.employeeId));
        const grossEarned = dto?.grossEarnedTotal ?? round2(D(it.gross).plus(D(it.overtime)).plus(D(it.commission))).toFixed(2);
        const totalDed = D(dto?.totalDeductionsAndAdvances ?? it.deductions);
        const advDed = D(dto?.advanceDeductionAmount ?? it.advanceDeduction);
        const netPaid = dto?.paidAt ? dto.netPaidAmount : (pay?.amount ?? dto?.accountingNet ?? it.net);
        const method = dto?.paymentMethod ?? pay?.paymentMethod;
        return {
          employeeId: Number(it.employeeId),
          employeeName: it.employeeName,
          jobTitle: it.position,
          isReversed: Boolean(it.isReversed),
          grossEarned,
          deductionsWithoutAdvances: totalDed.minus(advDed).gt(0) ? round2(totalDed.minus(advDed)).toFixed(2) : "0.00",
          advanceDeduction: round2(advDed).toFixed(2),
          accountingNet: dto?.accountingNet ?? it.net,
          netPaid,
          paymentMethodLabel: method ? (paymentMethodTerm(method)?.prose ?? method) : "—",
        };
      }),
    });
  };

  const activeItems = useMemo(() => items.filter((it) => !it.isReversed), [items]);
  const totals = useMemo(() => {
    const gross = run?.activeTotals?.totalGross ?? run?.totalGross ?? "0";
    const overtime = run?.activeTotals?.totalOvertime ?? run?.totalOvertime ?? "0";
    const commission = run?.activeTotals?.totalCommission ?? run?.totalCommission ?? "0";
    const deductions = run?.activeTotals?.totalDeductions ?? run?.totalDeductions ?? "0";
    const net = run?.activeTotals?.totalNet ?? run?.totalNet ?? "0";
    const advanceDeduction =
      run?.activeTotals?.totalAdvanceDeduction ??
      (items.length === 0
        ? "0.00"
        : round2(
            activeItems.reduce((s, it) => s.plus(D(it.advanceDeduction ?? 0)), D(0)),
          ).toFixed(2));
    if (items.length === 0) {
      return {
        gross,
        base: gross,
        allowances: "0.00",
        overtime,
        commission,
        deductions,
        advanceDeduction,
        net,
      };
    }
    let baseSum = D(0);
    let allowancesSum = D(0);
    for (const it of activeItems) {
      if (it.payType === "monthly") {
        baseSum = baseSum.plus(round2(D(it.gross).minus(D(it.allowances))));
        allowancesSum = allowancesSum.plus(round2(D(it.allowances)));
      } else {
        baseSum = baseSum.plus(round2(D(it.gross)));
      }
    }
    return {
      gross,
      base: round2(baseSum).toFixed(2),
      allowances: round2(allowancesSum).toFixed(2),
      overtime,
      commission,
      deductions,
      advanceDeduction,
      net,
    };
  }, [run, items.length, activeItems]);
  const activeEmployeeCount = run?.activeTotals?.employeeCount ?? run?.employeeCount ?? 0;

  const showItemTotals = !itemsFiltered;
  const itemColumns: ColumnDef<RunItem, unknown>[] = [
    {
      id: "employee",
      header: "الموظف",
      accessorFn: (p) => p.employeeName,
      enableSorting: false,
      meta: { width: "wide", wrap: true },
      footer: showItemTotals ? () => "الإجمالي" : undefined,
      cell: ({ row }) => {
        const p = row.original;
        const needsAttention = !p.isReversed && payrollItemNeedsAttention(p.note);
        return (
          <div className="flex items-center gap-2.5">
            <EmpAvatar name={p.employeeName} color={p.colorTag} photoUrl={p.photoUrl} sizePx={32} />
            <div>
              <div className={`font-medium text-sm ${p.isReversed ? "line-through text-muted-foreground" : ""}`}>
                {p.employeeName}
              </div>
              {p.position && <div className="text-2xs text-muted-foreground">{p.position}</div>}
              {p.isReversed && (
                <span className="mt-0.5 inline-flex rounded-full px-2 py-0.5 text-2xs font-medium badge-status-cancelled">
                  عُكس استحقاق البند
                </span>
              )}
              {needsAttention && (
                <div className="mt-0.5 flex items-center gap-1 text-2xs text-[var(--sem-warn)]" title={p.note ?? undefined}>
                  <TriangleAlert aria-hidden className="size-3 shrink-0" />
                  <span>ساعات غير محتسَبة</span>
                </div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      id: "branchSnapshot",
      header: "لقطة الفرع",
      accessorFn: (p) =>
        p.branchIdSnapshot ? (branchName.get(Number(p.branchIdSnapshot)) ?? `فرع #${p.branchIdSnapshot}`) : "عام للشركة",
      enableSorting: false,
      cell: ({ row }) => (
        <span className="text-xs">
          {row.original.branchIdSnapshot
            ? (branchName.get(Number(row.original.branchIdSnapshot)) ?? `فرع #${row.original.branchIdSnapshot}`)
            : "عام للشركة"}
          <span className="block text-2xs text-muted-foreground" dir="ltr">R{row.original.revisionNo}</span>
        </span>
      ),
    },
    {
      id: "payType",
      header: "نوع الأجر",
      accessorFn: (p) => payTypeLabel(p.payType),
      enableSorting: false,
      meta: { kind: "status" },
      cell: ({ row }) => (
        <span
          className={`inline-flex rounded-full px-2 py-0.5 text-2xs font-medium ${row.original.payType === "monthly" ? "bg-primary/10 text-primary" : "badge-stock-low"}`}
        >
          {payTypeLabel(row.original.payType)}
        </span>
      ),
    },
    {
      id: "base",
      header: "الأساسي / الساعات",
      accessorFn: (p) =>
        p.payType === "monthly"
          ? iqd(round2(D(p.gross).minus(D(p.allowances))).toFixed(2))
          : `${iqd(p.gross)} (${p.hours ?? "0"} س)`,
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => iqd(totals.base) : undefined,
      cell: ({ row }) => {
        const p = row.original;
        return p.payType === "monthly"
          ? iqd(round2(D(p.gross).minus(D(p.allowances))).toFixed(2))
          : `${iqd(p.gross)} (${p.hours ?? "0"} س)`;
      },
    },
    {
      id: "allowances",
      header: "البدلات",
      accessorFn: (p) => (p.payType === "monthly" ? iqd(p.allowances) : "—"),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => iqd(totals.allowances) : undefined,
      cell: ({ row }) => (
        <span className="text-muted-foreground">{row.original.payType === "monthly" ? iqd(row.original.allowances) : "—"}</span>
      ),
    },
    {
      id: "overtime",
      header: "إضافي",
      accessorFn: (p) => (D(p.overtime).gt(0) ? `+${iqd(p.overtime)}` : "—"),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => <span className="text-money-positive">+{iqd(totals.overtime)}</span> : undefined,
      cell: ({ row }) => (
        <span className="text-money-positive">{D(row.original.overtime).gt(0) ? `+${iqd(row.original.overtime)}` : "—"}</span>
      ),
    },
    {
      id: "commission",
      header: "عمولة",
      // عمولة المبيعات الملتقطة من تشغيلة العمولات المعتمدة — قراءة فقط (تُعدَّل بإعادة الاحتساب هناك).
      accessorFn: (p) => (D(p.commission).gt(0) ? `+${iqd(p.commission)}` : "—"),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => <span className="text-money-positive">+{iqd(totals.commission)}</span> : undefined,
      cell: ({ row }) => (
        <span className="text-money-positive">{D(row.original.commission).gt(0) ? `+${iqd(row.original.commission)}` : "—"}</span>
      ),
    },
    {
      id: "advanceDeduction",
      header: "استقطاع السلف",
      accessorFn: (p) => (D(p.advanceDeduction ?? 0).gt(0) ? `−${iqd(p.advanceDeduction)}` : "—"),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => <span className="text-money-negative">−{iqd(totals.advanceDeduction)}</span> : undefined,
      cell: ({ row }) => (
        <span className="text-money-negative">
          {D(row.original.advanceDeduction ?? 0).gt(0) ? `−${iqd(row.original.advanceDeduction)}` : "—"}
        </span>
      ),
    },
    {
      id: "deductions",
      header: "استقطاع",
      accessorFn: (p) => (D(p.deductions).gt(0) ? `−${iqd(p.deductions)}` : "—"),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => <span className="text-money-negative">−{iqd(totals.deductions)}</span> : undefined,
      cell: ({ row }) => (
        <span className="text-money-negative">
          {D(row.original.deductions).gt(0) ? `−${iqd(row.original.deductions)}` : "—"}
          {/* advances (بند 12ج): جزء السلفة المخصوم تلقائياً ضمن الاستقطاع. */}
          {D(row.original.advanceDeduction || 0).gt(0) && (
            <span className="block text-2xs text-muted-foreground">منه سلفة: {iqd(row.original.advanceDeduction)}</span>
          )}
          {D(penaltyProjection(row.original).penaltyDeduction ?? 0).gt(0) && (
            <span className="block text-2xs text-muted-foreground">منه عقوبات: {iqd(penaltyProjection(row.original).penaltyDeduction!)}</span>
          )}
          {penaltyProjection(row.original).penaltyDeduction == null && (
            <span className="block text-2xs text-muted-foreground">تفصيل العقوبات غير موثّق</span>
          )}
        </span>
      ),
    },
    {
      id: "net",
      header: "الصافي",
      accessorFn: (p) => iqd(p.net),
      enableSorting: false,
      meta: { kind: "money" },
      footer: showItemTotals ? () => iqd(totals.net) : undefined,
      cell: ({ row }) => <span className="font-bold">{iqd(row.original.net)}</span>,
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (p) => itemStatusLabel(p),
      enableSorting: false,
      meta: { kind: "status" },
      cell: ({ row }) => {
        if (row.original.isReversed) {
          return (
            <span className="inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap badge-status-cancelled">
              معكوس
            </span>
          );
        }
        const paidItem = activePaymentByEmployee.get(Number(row.original.employeeId)) ?? null;
        if (paidItem || (D(row.original.net).isZero() && (run?.status === "approved" || run?.status === "paid"))) {
          return (
            <span className="inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap badge-status-active">
              {itemStatusLabel(row.original)}
            </span>
          );
        }
        return <StatusBadge status={run!.status === "paid" ? "approved" : run!.status} />;
      },
    },
    {
      id: "actions",
      header: "",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: true },
      cell: ({ row }) => (
        <span className="whitespace-nowrap flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSlip(row.original)}
            className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
            title="معاينة قسيمة الراتب"
          >
            <FileText aria-hidden className="size-3.5" /> القسيمة
          </button>
          {!row.original.isReversed && (
            <button
              type="button"
              onClick={() => {
                const data = getPayslipData(row.original);
                if (data) printPayslip(data);
              }}
              className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
              aria-label={`طباعة قسيمة راتب ${row.original.employeeName ?? ""}`.trim()}
              title="طباعة وتحميل PDF لقسيمة الموظف"
            >
              <Printer aria-hidden className="size-3.5" />
            </button>
          )}
          {isDraft && !row.original.isReversed && (
            <button type="button" onClick={() => setEditItem(row.original)} className="text-xs text-muted-foreground font-medium hover:underline ms-1">
              تعديل
            </button>
          )}
        </span>
      ),
    },
  ];

  if (!me.isLoading && !ownerAccess) {
    return <div className="space-y-4">
      <PageHeader title="طلبات تحويل استقطاعات الرواتب" description="إنشاء طلب تحويل مقيد بفرعك دون الاطلاع على مسيرات الرواتب السرية." />
      <PayrollRemittanceRequestPanel />
      <Card><CardContent className="p-4 text-center text-xs text-muted-foreground">تفاصيل المسيرات ودفعات الموظفين محصورة بجلسة المالك.</CardContent></Card>
    </div>;
  }

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="الرواتب"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <AppSelect
              className="h-9"
              value={effectiveId != null ? String(effectiveId) : ""}
              onValueChange={(next) => setSelectedId(next ? Number(next) : null)}
              aria-label="المسيّر"
            >
              {runs.length === 0 && <option value="">لا مسيّرات</option>}
              {runs.map((r) => (
                <option key={r.id} value={String(r.id)}>
                  مسيّر {r.period} — {accrualStatusLabel(r.status)}
                </option>
              ))}
            </AppSelect>
            <Button onClick={() => setGenOpen(true)} disabled={busy}>
              <Plus className="size-4" /> توليد مسيّر
            </Button>
          </div>
        }
      />

      {/* تنبيه استباقي للمكونات القانونية والضمان */}
      {legalSettingsQ.data && !legalSettingsQ.data.socialSecurityEnabled && !legalSettingsQ.data.incomeTaxEnabled && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-1.5 text-xs text-[var(--sem-warn)]">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 shrink-0" />
            <span>المكوّنات القانونية (الضمان الاجتماعي وضريبة الدخل) معطّلة افتراضياً. يمكنك مراجعتها وضبطها بالتنسيق مع المحاسب القانوني.</span>
          </div>
          <Link href="/hr?tab=payroll-legal" className="font-semibold underline underline-offset-2 hover:opacity-80 shrink-0">
            مراجعة الإعدادات القانونية
          </Link>
        </div>
      )}

      {/* المؤشّرات */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
        <StatCard label="الأجر الأساس والمخصصات" value={iqd(totals.gross)} sub="قبل الإضافي والعمولة" icon={<Banknote aria-hidden className="size-4" />} />
        <StatCard label="العمل الإضافي" value={iqd(totals.overtime)} sub="د.ع" accent="var(--sem-pos)" icon={<AlarmClock aria-hidden className="size-4" />} />
        <StatCard label="استقطاع السلف" value={iqd(totals.advanceDeduction)} sub="سلف وأقساط قروض" accent="var(--sem-warn)" icon={<Minus aria-hidden className="size-4" />} />
        <StatCard label="إجمالي الاستقطاعات" value={iqd(totals.deductions)} sub="سلف وغياب وعقوبات" accent="var(--money-negative)" icon={<Minus aria-hidden className="size-4" />} />
        <StatCard label="الصافي المستحق" value={iqd(totals.net)} sub={run ? `د.ع — مسيّر ${run.period}` : "د.ع"} accent="var(--sem-info)" icon={<Wallet aria-hidden className="size-4" />} />
      </div>

      {/* أزرار دورة الحياة */}
      {run && (
        <div className="flex items-center gap-2 flex-wrap">
          <StatusBadge status={run.status} />
          {isPartiallyPaidRun && (
            <span className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium badge-stock-low">
              مصروف جزئياً: {settledSalaryObligationCount} من {activeRevisionSalaryObligations.length} موظف · المتبقي {iqd(openSalaryAmount)} د.ع
            </span>
          )}
          <span className="text-sm text-muted-foreground">مسيّر {run.period} — {activeEmployeeCount} موظف</span>
          <div className="flex-1" />
          {isDraft && (
            <>
              {advancePreflightBlocking ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled
                  title={advancePreflightTitle}
                >
                  <Check className="size-4" /> اعتماد الاستحقاق
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  title={
                    !isOwner
                      ? "الاعتماد محصور بحساب مالك نشط"
                      : commissionBlock
                        ? `${commissionBlock.title} — ${commissionBlock.body}`
                        : undefined
                  }
                  onClick={async () => {
                    if (uncoveredSalaryAdvances.length > 0) {
                      setCarryoverAllowUnapproved(false);
                      setCarryoverOpen(true);
                      return;
                    }
                    if (!(await confirm({ variant: "warning", title: `اعتماد استحقاق رواتب ${run.period}`, description: "سيُثبّت مصروف الفترة والتزامات الصافي والضريبة والضمان ونهاية الخدمة بتاريخ نهاية الشهر، بلا حركة نقدية. تُقفل البنود وتُحفظ بصمات السياسة واللقطة.", confirmText: "اعتماد الاستحقاق" }))) return;
                    approve.mutate({ id: Number(run.id), confirmedZeroAttendanceEmployeeIds: confirmedZeroExemptIds.length > 0 ? confirmedZeroExemptIds : undefined });
                  }}
                  disabled={busy || !isOwner || commissionBlocking}
                >
                  <Check className="size-4" /> اعتماد الاستحقاق
                </Button>
              )}
              {Number(run.revisionNo) === 0 ? (
                <Button variant="outline" size="sm" className="text-destructive" onClick={async () => { if (!(await confirmDelete({ description: `حذف مسودة رواتب ${run.period} وكل بنودها (${run.employeeCount} موظف) نهائيا؟` }))) return; cancel.mutate({ id: Number(run.id) }); }} disabled={busy}><X className="size-4" /> حذف المسودة</Button>
              ) : (
                <Button variant="outline" size="sm" onClick={() => generate.mutate({ period: run.period })} disabled={busy}>إعادة احتساب المسودة</Button>
              )}
            </>
          )}
          {canPayOpenSalary && (
            <>
              <Button size="sm" onClick={() => setPayOpen(true)} disabled={busy || commissionBlocking}>
                <Wallet className="size-4" /> {isPaid ? "إعادة دفع الالتزامات المفتوحة" : "صرف صافي الرواتب"}
              </Button>
              {isApproved && <Button variant="outline" size="sm" onClick={async () => { if (!(await confirm({ variant: "warning", title: `إعادة مسيّر رواتب ${run.period} إلى مسوّدة`, description: "سيُنشئ النظام عكساً استحقاقياً كاملاً، يعكس تسويات السلف، ويرفع رقم المراجعة قبل السماح بالتعديل. لا توجد حركة نقدية في هذه الخطوة.", confirmText: "عكس الاستحقاق وإعادة" }))) return; cancel.mutate({ id: Number(run.id), reason: "إعادة للمسودة من شاشة الرواتب" }); }} disabled={busy}>
                إعادة لمسوّدة
              </Button>}
            </>
          )}
          {isPaid && (
            <span className="text-xs text-muted-foreground flex flex-wrap items-center gap-2">
              <span>{D(openSalaryAmount).gt(0) ? `أُعيد جزء من الصرف: متبقٍ لإعادة الدفع ${iqd(openSalaryAmount)} د.ع على ${openSalaryObligations.length} موظف.` : "لإعادة المسيّر: أثبت أولاً إعادة كل دفعة راتب فعلياً من سجل الدفعات أدناه، ثم أعده إلى المسوّدة."}</span>
              <Link href={`/hr?tab=remediation&period=${encodeURIComponent(run.period)}`} className="font-medium text-primary hover:underline">المعالجة التصحيحية</Link>
            </span>
          )}
        </div>
      )}

      {run && (
        <PayrollHistoricalResolutionBar
          period={run.period}
          isDraft={isDraft}
          isOwner={isOwner}
          employeeIds={activeItems.map((it) => Number(it.employeeId))}
          items={activeItems.map((it) => ({ id: it.id, employeeId: it.employeeId, employeeName: it.employeeName }))}
          onResolved={refresh}
        />
      )}

      {run && isDraft && (
        <PayrollPreflightBanner
          period={run.period}
          enabled={ownerAccess && isDraft}
          mode="draft"
          onResolved={refresh}
          confirmedZeroAttendanceEmployeeIds={confirmedZeroExemptIds}
          onToggleZeroAttendanceEmployee={toggleZeroExemptEmployee}
        />
      )}

      {commissionBlock && (
        <Card className={commissionBlock.selfBlocked ? "border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)]" : "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]"}>
          <CardContent className="p-3">
            <div className="flex flex-wrap items-start gap-2">
              <ShieldCheck
                aria-hidden
                className={`size-4 mt-0.5 shrink-0 ${commissionBlock.selfBlocked ? "text-[var(--sem-neg)]" : "text-[var(--sem-warn)]"}`}
              />
              <div className="flex-1 text-xs leading-relaxed">
                <span className={`font-medium ${commissionBlock.selfBlocked ? "text-[var(--sem-neg)]" : "text-[var(--sem-warn)]"}`}>
                  {commissionBlock.title}
                </span>{" "}
                — {commissionBlock.body}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isOwner && isDraft && run && (
                  <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || advancePreflightBlocking} title={advancePreflightBlocking ? advancePreflightTitle : undefined}
                    onClick={async () => {
                      if (uncoveredSalaryAdvances.length > 0) { setCarryoverAllowUnapproved(true); setCarryoverOpen(true); return; }
                      if (!(await confirm({ variant: "warning", title: "اعتماد الرواتب الأساسية دون انتظار العمولات", description: `سيُعتمد مسيّر رواتب ${run.period} بصرف الرواتب الأساسية الآن دون حظر؛ وتُعالج العمولات عند اعتمادها لاحقاً.`, confirmText: "اعتماد الرواتب الآن" }))) return;
                      approve.mutate({ id: Number(run.id), allowUnapprovedCommissions: true, confirmedZeroAttendanceEmployeeIds: confirmedZeroExemptIds.length > 0 ? confirmedZeroExemptIds : undefined });
                    }}
                  >
                    اعتماد الرواتب دون انتظار العمولات
                  </Button>
                )}
                <Link
                  href="/hr?tab=commission-runs"
                  className="shrink-0 whitespace-nowrap text-xs font-medium text-primary hover:underline"
                >
                  فتح تشغيلات العمولة
                </Link>
              </div>
            </div>
          </CardContent>
        </Card>
      )}
      {!commissionBlock && run && isDraft && (commissionReadiness?.terminatedOnlyCount ?? 0) > 0 && (
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          ملاحظة عمولات: يوجد {commissionReadiness?.terminatedOnlyCount} موظف مفصول لديه سجل عمولة/استرداد عكسي للشهر {run.period} — لا يحظر ذلك اعتماد أو صرف رواتب بقية الموظفين.
        </div>
      )}

      {/* لوحة الانتباه — أيامٌ بلا انصراف: ساعاتٌ غير محتسَبة في بنودٍ قائمة (لا استبعاد) */}
      {attentionItems.length > 0 && (
        <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]">
          <CardContent className="p-3 space-y-2">
            <div className="flex items-start gap-2">
              <TriangleAlert aria-hidden className="size-4 mt-0.5 shrink-0 text-[var(--sem-warn)]" />
              <div className="text-xs leading-relaxed">
                <span className="font-medium text-[var(--sem-warn)]">
                  {attentionItems.length} موظف بأيام بلا بصمة انصراف
                </span>{" "}
                — ساعات تلك الأيام <b>غير محتسَبة</b> في أجورهم، وبقيّة أيامهم محتسَبة كاملةً.
                {isDraft
                  ? " الحسم قبل الاعتماد: صحّح البصمة من كشف الموظف، ثم احذف هذه المسوّدة وأعد التوليد."
                  : " المسيّر لم يعد مسوّدة — أعِده إلى مسوّدة أولاً إن أردت استرداد هذه الساعات."}
              </div>
            </div>
            <ul className="space-y-1 ps-6">
              {attentionItems.map((p) => (
                <li key={p.id} className="text-2xs">
                  <span className="font-medium">{p.employeeName}</span>
                  <span className="text-muted-foreground"> — {p.note}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* جدول البنود */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>
            {run ? `مسيّر رواتب ${run.period} — ${activeItems.length} موظف` : "مسيّر الرواتب"}
            {itemsFiltered && (
              <span className="ms-2 text-xs font-normal text-muted-foreground">
                (المعروض {visibleItems.length} من {items.length})
              </span>
            )}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <UnifiedSearchInput
              debounceMs={0}
              value={itemQ}
              onChange={setItemQ}
              placeholder="بحث باسم الموظف…"
              aria-label="بحث باسم الموظف"
              className="w-44"
              inputClassName="h-8"
              barcode={false}
            />
            <AppSelect
              value={payTypeF}
              onValueChange={setPayTypeF}
              size="sm"
              className="w-32"
              aria-label="نوع الأجر"
            >
              <option value="">كل الأنواع</option>
              {PAY_TYPES.map((t) => (
                <option key={t.key} value={t.key}>{t.label}</option>
              ))}
            </AppSelect>
            <Button variant="outline" size="sm" disabled={!activeVisibleItems.length} onClick={onExportItems}>
              <FileSpreadsheet className="size-4" /> تصدير Excel
            </Button>
            <Button variant="outline" size="sm" disabled={!activeVisibleItems.length} onClick={onPrintSignatureSheet}>
              <Printer className="size-4" /> كشف التوقيع
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!activeVisibleItems.length}
              onClick={onExportAllPayslips}
              title="تصدير وتحميل قسائم الرواتب لكافة الموظفين المعروضين في ملف PDF موحد"
            >
              <FileText className="size-4" /> تصدير قسائم الرواتب (PDF)
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<RunItem>
            columns={itemColumns}
            data={visibleItems}
            searchable={false}
            externalFiltersActive={itemsFiltered}
            pageSize={Infinity}
            loading={runQ.isLoading}
            errorState={{ isError: runQ.isError, message: runQ.error?.message, onRetry: () => void runQ.refetch() }}
            getRowClassName={(p) =>
              p.isReversed
                ? "opacity-60 bg-muted/40"
                : payrollItemNeedsAttention(p.note)
                  ? "bg-[var(--sem-warn-bg)]/60"
                  : undefined
            }
            emptyState={itemsEmptyMessage}
            emptyFilteredState={itemsEmptyMessage}
          />
        </CardContent>
      </Card>

      {run && <PayrollAccrualOperations run={run} onChanged={refresh} />}

      <PayrollPaymentDialog
        open={payOpen}
        run={run ? (() => {
          const hasSalaryObligations = (run.obligations ?? []).some(
            (o) => o.kind === "SALARY_NET" && Number(o.revisionNo) === Number(run.revisionNo),
          );
          const itemById = new Map(run.items.map((it) => [Number(it.id), it]));
          const payableItems = openSalaryObligations
            .filter((o) => o.itemId != null)
            .map((o) => {
              const it = itemById.get(Number(o.itemId));
              return {
                itemId: Number(o.itemId),
                employeeId: Number(o.employeeId ?? it?.employeeId ?? 0),
                employeeName: it?.employeeName ?? `موظف #${o.employeeId ?? "—"}`,
                branchId: o.branchIdSnapshot != null ? Number(o.branchIdSnapshot) : null,
                remainingAmount: String(o.remainingAmount),
                preferredPayoutMethod:
                  (it as { preferredPayoutMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null } | undefined)
                    ?.preferredPayoutMethod ?? "CASH",
              };
            });
          return {
            id: Number(run.id),
            period: run.period,
            branchId: run.branchId ?? null,
            totalNet: hasSalaryObligations ? openSalaryAmount : (run.activeTotals?.totalNet ?? run.totalNet),
            originalTotalNet: run.activeTotals?.totalNet ?? run.totalNet,
            employeeCount: hasSalaryObligations ? openSalaryObligations.length : activeEmployeeCount,
            createdBy: run.createdBy,
            items: payableItems,
          };
        })() : null}
        onClose={() => setPayOpen(false)}
        onPaid={refresh}
      />

      <PayrollCarryoverShortfallDialog
        open={carryoverOpen}
        period={run?.period ?? ""}
        shortfalls={uncoveredSalaryAdvances}
        submitting={approve.isPending}
        onClose={() => { setCarryoverOpen(false); setCarryoverAllowUnapproved(false); }}
        onConfirm={(decisions) => {
          if (!run) return;
          approve.mutate(
            { id: Number(run.id), ...(carryoverAllowUnapproved ? { allowUnapprovedCommissions: true } : {}), confirmedZeroAttendanceEmployeeIds: confirmedZeroExemptIds.length > 0 ? confirmedZeroExemptIds : undefined, carryOverUncoveredAdvances: decisions },
            { onSuccess: () => { setCarryoverOpen(false); setCarryoverAllowUnapproved(false); } },
          );
        }}
      />

      {/* حوار توليد مسيّر */}
      <Dialog
        open={genOpen}
        onOpenChange={(o) => {
          if (!o) {
            setGenOpen(false);
            setStaleAttendanceErr(null);
            setAllowStaleAttendance(false);
            setStaleAttendanceReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader><DialogTitle>توليد مسيّر رواتب</DialogTitle></DialogHeader>
          <div className="space-y-3 py-1">
            <div>
              <Label htmlFor="gen-period">الشهر (YYYY-MM)</Label>
              <Input
                id="gen-period"
                type="month"
                value={genPeriod}
                onChange={(e) => {
                  setGenPeriod(e.target.value);
                  setStaleAttendanceErr(null);
                  setAllowStaleAttendance(false);
                  setStaleAttendanceReason("");
                }}
                dir="ltr"
                className="tabular-nums"
              />
            </div>
            <BiometricReadinessBanner period={genPeriod} />
            <HistoricalAttendanceAttestation period={genPeriod} enabled={genOpen && ownerAccess} />
            <PayrollPreflightBanner period={genPeriod} enabled={genOpen && ownerAccess} mode="generate" />
            {staleAttendanceErr && (
              <div className="space-y-2 rounded-lg border border-destructive/50 bg-destructive/5 p-3 text-xs">
                <p className="font-bold text-destructive">تعذّر مزامنة/طيّ بصمات الحضور تلقائياً قبل توليد الرواتب</p>
                <p className="text-muted-foreground">{staleAttendanceErr}</p>
                {ownerAccess && (
                  <div className="space-y-2 border-t border-destructive/20 pt-2">
                    <label className="flex items-start gap-2 text-xs font-medium">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4"
                        checked={allowStaleAttendance}
                        onChange={(e) => setAllowStaleAttendance(e.target.checked)}
                      />
                      <span>تجاوز طارئ موثّق (مالك/مدير): توليد المسوّدة على بيانات الحضور المخزّنة حالياً ومراجعتها يدوياً قبل الاعتماد</span>
                    </label>
                    {allowStaleAttendance && (
                      <Input
                        value={staleAttendanceReason}
                        onChange={(e) => setStaleAttendanceReason(e.target.value)}
                        aria-label="سبب التجاوز الطارئ للحضور"
                        placeholder="اكتب سبب التجاوز الطارئ (10 أحرف على الأقل)…"
                      />
                    )}
                  </div>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              يُولَّد مسيّر مسوّدة لكل الموظفين غير منتهي الخدمة: الراتب الأساسي + البدلات للشهريين، ومجموع أجر الساعات للساعيين.
              الإضافي والاستقطاع صفر ابتداءً ويُحرَّران من زر «تعديل» قبل الاعتماد.
              وإن وُجدت تشغيلة عمولات <b>معتمدة</b> لنفس الشهر (تبويب «تشغيلات العمولة») يُدرَج بند «عمولة» لكل موظف تلقائياً.
              وتُملأ استقطاعات <b>سلف الموظفين</b> النشطة تلقائياً ضمن الاستقطاع (تبويب «سلف الموظفين»).
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGenOpen(false)}>إلغاء</Button>
            <Button
              onClick={() =>
                generate.mutate({
                  period: genPeriod,
                  ...(allowStaleAttendance
                    ? { allowStaleAttendance: true, staleAttendanceReason: staleAttendanceReason.trim() }
                    : {}),
                })
              }
              disabled={
                generate.isPending ||
                !genPeriod ||
                (allowStaleAttendance && staleAttendanceReason.trim().length < 10)
              }
            >
              {generate.isPending ? "جارٍ التوليد…" : allowStaleAttendance ? "توليد بالتجاوز الطارئ" : "توليد"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PayrollEditItemDialog
        item={editItem}
        onClose={() => setEditItem(null)}
        onSave={(overtime, manualWageReduction, note) =>
          editItem &&
          updateItemM.mutate({
            itemId: Number(editItem.id),
            overtime,
            manualWageReduction,
            note,
          })
        }
        saving={updateItemM.isPending}
      />

      <PayrollSlipPreviewDialog
        slip={slip}
        period={run?.period}
        onClose={() => setSlip(null)}
        onPrint={() => {
          const data = slip ? getPayslipData(slip) : null;
          if (data) printPayslip(data);
        }}
      />
    </div>
  );
}
