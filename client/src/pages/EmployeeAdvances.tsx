import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
/* ============================================================================
 * شاشة سلف الموظفين — تبويب في hub الموارد البشرية (بند 12ج).
 *
 * قائمة شهرية موحّدة لطلبات السلف وصرفها وتسويتها. الطلب بلا أثر مالي؛ الصرف فقط
 * يخرج من درج وردية المنفّذ، ثم يُخصم كاملاً من مسيّر الشهر نفسه بلا ترحيل.
 * ========================================================================== */
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  ScopedBranchSelect,
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "@/components/form/ScopedBranchSelect";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { FilterField, ListToolbar } from "@/components/list";
import { confirm } from "@/lib/confirm";
import { currentBaghdadMonth } from "@/lib/businessMonth";
import { fmtDate } from "@/lib/date";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D } from "@/lib/money";
import {
  moduleAccessAllowed,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import { Check, CalendarClock, HandCoins, Printer, Receipt, ShieldAlert, Wallet, X } from "lucide-react";
import { useMemo, useState } from "react";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import {
  AdvanceDisburseDialog,
  type AdvanceDisburseTarget,
} from "@/components/hr/AdvanceDisburseDialog";
import { AdvanceGrantDialog } from "@/components/hr/AdvanceGrantDialog";
import { AdvanceWorkflowStepper } from "@/components/hr/AdvanceWorkflowStepper";
import {
  DeferLoanInstallmentDialog,
  type DeferLoanInstallmentTarget,
} from "@/components/hr/DeferLoanInstallmentDialog";
import {
  ExpiredAdvanceRemediationDialog,
  type ExpiredAdvanceTarget,
} from "@/components/hr/ExpiredAdvanceRemediationDialog";
import {
  ShortageAdvanceWaiverDialog,
  isSystemShortageAdvance,
  type ShortageAdvanceWaiverTarget,
} from "@/components/hr/ShortageAdvanceWaiverDialog";
import { EmployeeAdvanceRepaymentPanel } from "@/components/hr/EmployeeAdvanceRepaymentPanel";
import { PendingAdvanceRequestsQueue } from "@/components/hr/PendingAdvanceRequestsQueue";
import { toExcelMoney } from "@/lib/payrollAccrual";

const STATUS_LABEL: Record<string, string> = {
  ACTIVE: "نشطة",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  APPROVED: "معتمدة ولم تُصرف",
  REJECTED: "مرفوضة",
  EXPIRED: "منتهية الشهر",
  LEGACY_UNCLASSIFIED: "تاريخية غير مصنفة",
  SETTLED: "مسوّاة",
  CANCELLED: "ملغاة",
};
const STATUS_CLS: Record<string, string> = {
  ACTIVE: "badge-status-pending",
  PENDING_APPROVAL: "badge-stock-low",
  APPROVED: "badge-status-pending",
  REJECTED: "bg-destructive/10 text-destructive",
  EXPIRED: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  LEGACY_UNCLASSIFIED: "bg-muted text-muted-foreground",
  SETTLED: "badge-status-active",
  CANCELLED: "bg-muted text-muted-foreground",
};
const STATUS_TITLE: Record<string, string> = {
  ACTIVE: "نشطة — تُخصم كاملةً من مسيّر شهرها دون ترحيل",
  PENDING_APPROVAL:
    "طلب مسجَّل بلا أثر مالي حتى الاعتماد والصرف من درج وردية المنفّذ",
  APPROVED: "معتمدة بلا أثر مالي حتى تنفيذ الصرف من درج وردية المنفّذ",
  REJECTED: "مرفوضة بلا أثر نقدي أو محاسبي",
  EXPIRED: "انتهى شهر الطلب دون صرفه؛ يُلغى ويعاد احتساب طلب الشهر الجاري",
  LEGACY_UNCLASSIFIED:
    "سجل تاريخي لا يحمل تصنيف شهر موثوقاً؛ محجوب عن الصرف والراتب حتى المراجعة",
  // Codex P2 (٢٤/٨): مسارُ التسوية ليس واحداً — لوحةُ سدادٍ يدويّ (تحت الجدول) تعتمد ⇒
  // remaining=0 وSETTLED دون أيّ خصمٍ من راتب. لا نُلبس مدقّقاً/HR قصّةً مالية ليست بالضرورة صحيحة.
  SETTLED:
    "مسوّاة — استُوفي المبلغ كاملاً (خصماً من الرواتب أو سداداً مباشراً)",
  CANCELLED: "ملغاة — أُلغيت قبل بدء الخصم (سند الصرف لم يُعكَس آلياً)",
};
/** صفُّ سلفة موظّف — مشتقٌّ من عقد `payroll.advancesList` فلا ينجرف عن الخادم. */
type AdvanceRow = RouterOutputs["payroll"]["advancesList"][number];

export interface EmployeeAdvanceSummaryInput {
  amount: string;
  remaining: string;
  status: string;
  workflowStatus: string;
  sourceType: string;
  financiallyDisbursed: boolean;
}

export interface EmployeeAdvanceSummaryBucket {
  count: number;
  amount: string;
}

export interface EmployeeAdvanceSummary {
  requestedUndisbursed: EmployeeAdvanceSummaryBucket;
  disbursed: EmployeeAdvanceSummaryBucket;
  settled: EmployeeAdvanceSummaryBucket;
  outstanding: EmployeeAdvanceSummaryBucket;
  legacyReview: EmployeeAdvanceSummaryBucket;
}

/**
 * يفصل حقيقة السلفة المالية عن دورة طلبها. الطلبات المرفوضة/الملغاة/المنتهية
 * لا تُحسب صرفاً، والسلفة المصروفة ثم الملغاة مستبعدة لأن أثر صرفها عُكس.
 * `settled` مبلغٌ مستوفى فعلياً، لذا يشمل التسوية الجزئية لسلفة ما زالت ACTIVE.
 */
export function summarizeEmployeeAdvances(
  rows: readonly EmployeeAdvanceSummaryInput[],
): EmployeeAdvanceSummary {
  const buckets = {
    requestedUndisbursed: { count: 0, amount: D(0) },
    disbursed: { count: 0, amount: D(0) },
    settled: { count: 0, amount: D(0) },
    outstanding: { count: 0, amount: D(0) },
    legacyReview: { count: 0, amount: D(0) },
  };

  for (const row of rows) {
    const amount = D(row.amount);
    const remaining = D(row.remaining);
    const requiresLegacyReview =
      row.status === "LEGACY_UNCLASSIFIED" ||
      row.workflowStatus === "LEGACY_UNCLASSIFIED" ||
      row.sourceType === "LEGACY_UNCLASSIFIED";

    if (requiresLegacyReview) {
      buckets.legacyReview.count += 1;
      buckets.legacyReview.amount = buckets.legacyReview.amount.plus(
        row.financiallyDisbursed ? remaining : amount,
      );
      continue;
    }

    if (!row.financiallyDisbursed) {
      if (row.status === "PENDING_APPROVAL" || row.status === "APPROVED") {
        buckets.requestedUndisbursed.count += 1;
        buckets.requestedUndisbursed.amount =
          buckets.requestedUndisbursed.amount.plus(amount);
      }
      continue;
    }

    if (row.status !== "ACTIVE" && row.status !== "SETTLED") continue;

    buckets.disbursed.count += 1;
    buckets.disbursed.amount = buckets.disbursed.amount.plus(amount);

    const settled = amount.minus(remaining);
    if (settled.gt(0)) {
      buckets.settled.count += 1;
      buckets.settled.amount = buckets.settled.amount.plus(settled);
    }
    if (remaining.gt(0)) {
      buckets.outstanding.count += 1;
      buckets.outstanding.amount = buckets.outstanding.amount.plus(remaining);
    }
  }

  return {
    requestedUndisbursed: {
      count: buckets.requestedUndisbursed.count,
      amount: buckets.requestedUndisbursed.amount.toFixed(2),
    },
    disbursed: {
      count: buckets.disbursed.count,
      amount: buckets.disbursed.amount.toFixed(2),
    },
    settled: {
      count: buckets.settled.count,
      amount: buckets.settled.amount.toFixed(2),
    },
    outstanding: {
      count: buckets.outstanding.count,
      amount: buckets.outstanding.amount.toFixed(2),
    },
    legacyReview: {
      count: buckets.legacyReview.count,
      amount: buckets.legacyReview.amount.toFixed(2),
    },
  };
}

function advanceClassificationLabel(row: AdvanceRow): string {
  if (!row.financiallyDisbursed) {
    if (
      row.status === "LEGACY_UNCLASSIFIED" ||
      row.workflowStatus === "LEGACY_UNCLASSIFIED" ||
      !row.payrollPeriod
    ) {
      return "طلب تاريخي غير مصنف — لم يُصرف";
    }
    return `طلب شهر ${row.payrollPeriod} — لم يُصرف`;
  }
  if (row.sourceType === "LEGACY_UNCLASSIFIED") {
    return "ذمة تاريخية غير مصنفة — لا شهر خصم";
  }
  if (row.sourceType === "OTHER_DEDUCTION") {
    return row.monthlyDeduction != null
      ? `ذمة أخرى — الاستقطاع المعتمد ${iqd(row.monthlyDeduction)}`
      : "ذمة أخرى — وفق الاستقطاع المعتمد";
  }
  if (row.sourceType === "INSTALLMENT_LOAN") {
    const base = `قرض مقسّط (${row.installmentsCount ?? "—"} شهر) — القسط ${iqd(row.monthlyDeduction ?? 0)}`;
    return row.deferredForPeriod ? `${base} · مؤجل لشهر ${row.deferredForPeriod}` : base;
  }
  return row.payrollPeriod
    ? `سلفة راتبية — شهر الخصم ${row.payrollPeriod}`
    : "سلفة راتبية — شهر الخصم غير محدد";
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${STATUS_CLS[status] ?? "bg-muted text-muted-foreground"}`}
      title={STATUS_TITLE[status] ?? undefined}
    >
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export default function EmployeeAdvances() {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  // مرآة الخادم: `payroll.advanceGrant` و`payroll.advanceCancel` = `hrWrite` (hr:FULL) —
  // server/routers/payrollRouter.ts:522/547. إخفاءُ زرّ «منح سلفة» على من لا يستطيع الحفظ (بدل
  // فتحِ حوارٍ يُرفض عند submit).
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;
  const canGrant = can(
    "payroll.advanceGrant",
    !!me.data?.role &&
      moduleAccessAllowed(
        me.data.role as RoleKey,
        (me.data.permissionsOverride ?? null) as PermissionMap | null,
        "hr",
        "FULL",
        ["manager"],
      ),
  );
  const [status, setStatus] = useState<
    | ""
    | "ACTIVE"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "REJECTED"
    | "EXPIRED"
    | "LEGACY_UNCLASSIFIED"
    | "SETTLED"
    | "CANCELLED"
  >("");
  const [empFilter, setEmpFilter] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [period, setPeriod] = useState(() => currentBaghdadMonth());
  const [q, setQ] = useState("");
  const [grantOpen, setGrantOpen] = useState(false);
  const [disburseTarget, setDisburseTarget] =
    useState<AdvanceDisburseTarget | null>(null);
  const [expiredTarget, setExpiredTarget] =
    useState<ExpiredAdvanceTarget | null>(null);
  const [deferTarget, setDeferTarget] =
    useState<DeferLoanInstallmentTarget | null>(null);
  const [waiverTarget, setWaiverTarget] =
    useState<ShortageAdvanceWaiverTarget | null>(null);

  const empOpts = trpc.employees.formOptions.useQuery(undefined, {
    enabled: can("employees.formOptions"),
  });
  const allEmpsQ = trpc.employees.list.useQuery(
    { limit: 500 },
    { enabled: can("employees.list") },
  );
  const allEmployees = useMemo(() => {
    if (allEmpsQ.data?.rows) {
      return allEmpsQ.data.rows.map((e) => ({ id: e.id, name: e.fullName }));
    }
    return empOpts.data?.managers ?? [];
  }, [allEmpsQ.data?.rows, empOpts.data?.managers]);
  const canSelectAnyBranch =
    canUserCrossBranches(me.data) ||
    ((me.data?.role === "accountant" || me.data?.role === "auditor") &&
      me.data?.branchId == null);
  const branchActor =
    canSelectAnyBranch && me.data ? { ...me.data, role: "admin" } : me.data;
  const effectiveBranchId = resolveScopedBranchFilter(branchActor, branchFilter);
  const branchesQ = trpc.branches.list.useQuery(undefined, {
    enabled: can("branches.list"),
  });
  const branchMap = useMemo(
    () =>
      new Map(
        (branchesQ.data ?? []).map((b) => [Number(b.id), String(b.name)]),
      ),
    [branchesQ.data],
  );
  const printVoucher = useSafeHrVoucherPrinter(can, branchMap);
  const canApproveAndDisburse = can(
    "payroll.approveAndDisburseAdvanceRequest",
    canGrant,
  );
  const canReviewQueue = can("hrEnterprise.loans.review", canGrant);

  const ignorePeriodFilter = status === "LEGACY_UNCLASSIFIED" || status === "EXPIRED";
  const listInput = useMemo(
    () => ({
      status: (status || undefined) as Exclude<typeof status, ""> | undefined,
      employeeId: empFilter ? Number(empFilter) : undefined,
      branchId: effectiveBranchId,
      period: ignorePeriodFilter ? undefined : period || undefined,
    }),
    [status, empFilter, effectiveBranchId, period, ignorePeriodFilter],
  );
  const listQ = trpc.payroll.advancesList.useQuery(listInput, {
    enabled: can("payroll.advancesList"),
  });
  const rows = listQ.data ?? [];

  const filtered = useMemo(() => {
    const t = q.trim();
    if (!t) return rows;
    return rows.filter(
      (r) => r.employeeName.includes(t) || (r.voucherNumber ?? "").includes(t),
    );
  }, [rows, q]);

  const summary = useMemo(
    () => summarizeEmployeeAdvances(filtered),
    [filtered],
  );

  const refresh = () => utils.payroll.advancesList.invalidate();

  const cancelM = trpc.payroll.advanceCancel.useMutation({
    onSuccess: async (res) => {
      notify.ok(res.voucherNotice);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const cancelRequestM = trpc.hrEnterprise.loans.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب السلفة غير المصروف دون أثر مالي");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const reviewRequestM = trpc.hrEnterprise.loans.review.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.status === "APPROVED"
          ? "تم اعتماد طلب السلفة؛ جاهز للصرف من الدرج أو الخزينة"
          : "تم رفض طلب السلفة",
      );
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  // أعمدة الجدول — تقرأ صلاحية المنح وحالة طفرة الإلغاء، فتُبنى في جسم المكوّن.
  const columns: ColumnDef<AdvanceRow, unknown>[] = [
    {
      id: "employee",
      header: "الموظف",
      accessorFn: (r) => r.employeeName,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => (
        <div className="flex items-center gap-2.5">
          <EmpAvatar name={row.original.employeeName} sizePx={30} />
          <div>
            <div className="font-medium text-sm">
              {row.original.employeeName}
            </div>
            {(row.original.position || row.original.note) && (
              <div className="text-2xs text-muted-foreground">
                {[row.original.position, row.original.note]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            )}
          </div>
        </div>
      ),
    },
    {
      id: "branch",
      header: "الفرع",
      accessorFn: (r) => r.branchName ?? "—",
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          {row.original.branchName ?? "—"}
        </span>
      ),
    },
    {
      id: "amount",
      header: "المبلغ",
      accessorFn: (r) => iqd(r.amount),
      meta: { kind: "money" },
      cell: ({ row }) => iqd(row.original.amount),
    },
    {
      id: "remaining",
      header: "المتبقّي",
      accessorFn: (r) => iqd(r.remaining),
      meta: { kind: "money" },
      cell: ({ row }) => (
        <span
          className={`font-bold ${D(row.original.remaining).gt(0) && row.original.status === "ACTIVE" ? "text-money-negative" : ""}`}
        >
          {row.original.financiallyDisbursed
            ? iqd(row.original.remaining)
            : "لم يُصرف"}
        </span>
      ),
    },
    {
      id: "monthlyDeduction",
      header: "التصنيف / شهر الخصم",
      accessorFn: advanceClassificationLabel,
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">
          {advanceClassificationLabel(row.original)}
        </span>
      ),
    },
    {
      id: "voucherNumber",
      header: "سند الصرف",
      accessorFn: (r) => r.voucherNumber ?? "—",
      meta: { kind: "code", align: "center" },
      cell: ({ row }) => (
        <span className="text-xs">{row.original.voucherNumber ?? "—"}</span>
      ),
    },
    {
      id: "grantedAt",
      header: "التاريخ",
      accessorFn: (r) => fmtDate(r.grantedAt),
      meta: { kind: "date" },
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">
          {fmtDate(row.original.grantedAt)}
        </span>
      ),
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (r) => STATUS_LABEL[r.status] ?? r.status,
      meta: { kind: "status" },
      cell: ({ row }) => (
        <div>
          <StatusBadge status={row.original.status} />
          <AdvanceWorkflowStepper workflowStatus={row.original.workflowStatus} />
        </div>
      ),
    },
    {
      id: "actions",
      header: "",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: true },
      cell: ({ row }) => {
        const r = row.original;
        const cancellableRequest =
          r.requestId != null &&
          [
            "PENDING_APPROVAL",
            "APPROVED",
            "EXPIRED",
            "LEGACY_UNCLASSIFIED",
          ].includes(r.status);
        if (cancellableRequest) {
          const canReviewReq = can("hrEnterprise.loans.review", canGrant);
          const canDisburseReq = can("hrEnterprise.loans.disburse", canGrant);
          const busyReq =
            cancelRequestM.isPending || reviewRequestM.isPending;
          const canApproveSelfOrOther =
            isOwner || (me.data?.id != null && Number(r.createdBy) !== Number(me.data.id));
          return (
            <div className="flex flex-wrap items-center gap-2">
              {r.status === "PENDING_APPROVAL" && canReviewReq && canApproveSelfOrOther && (
                <>
                  <button
                    type="button"
                    className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
                    disabled={busyReq}
                    onClick={async () => {
                      const ok = await confirm({
                        title: `اعتماد طلب سلفة ${r.employeeName}`,
                        description: `اعتماد سلفة بمبلغ ${iqd(r.amount)} د.ع تمهيداً لصرفها؟`,
                        confirmText: "اعتماد الطلب",
                      });
                      if (ok) reviewRequestM.mutate({ id: r.requestId!, action: "APPROVE" });
                    }}
                  >
                    <Check className="size-3.5" aria-hidden /> موافقة
                  </button>
                  <button
                    type="button"
                    className="text-xs text-destructive font-medium hover:underline inline-flex items-center gap-1"
                    disabled={busyReq}
                    onClick={async () => {
                      const ok = await confirm({
                        variant: "danger",
                        title: `رفض طلب سلفة ${r.employeeName}`,
                        description: `رفض طلب السلفة بمبلغ ${iqd(r.amount)} د.ع؟`,
                        confirmText: "رفض الطلب",
                      });
                      if (ok) {
                        reviewRequestM.mutate({
                          id: r.requestId!,
                          action: "REJECT",
                          rejectionReason: "تم الرفض من الإدارة",
                        });
                      }
                    }}
                  >
                    <X className="size-3.5" aria-hidden /> رفض
                  </button>
                </>
              )}
              {r.status === "APPROVED" && canDisburseReq && (
                <button
                  type="button"
                  className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
                  disabled={busyReq}
                  onClick={() =>
                    setDisburseTarget({
                      requestId: r.requestId!,
                      employeeName: r.employeeName,
                      amount: String(r.amount),
                      payrollPeriod: r.payrollPeriod,
                    })
                  }
                >
                  <Wallet className="size-3.5" aria-hidden /> صرف
                </button>
              )}
              {r.status === "EXPIRED" &&
                can("hrEnterprise.loans.resolveExpired", canGrant) && (
                  <button
                    type="button"
                    className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
                    disabled={busyReq}
                    onClick={() =>
                      setExpiredTarget({
                        requestId: r.requestId!,
                        employeeName: r.employeeName,
                        amount: String(r.amount),
                        payrollPeriod: r.payrollPeriod,
                        status: r.workflowStatus,
                      })
                    }
                  >
                    معالجة
                  </button>
                )}
              <button
                type="button"
                className="text-xs text-destructive font-medium hover:underline inline-flex items-center gap-1"
                onClick={async () => {
                  const ok = await confirm({
                    variant: "danger",
                    title: `إلغاء طلب سلفة ${r.employeeName}`,
                    description:
                      "سيُلغى الطلب غير المصروف دون حركة نقدية أو قيد محاسبي.",
                    confirmText: "إلغاء الطلب",
                  });
                  if (ok) {
                    cancelRequestM.mutate({
                      id: r.requestId!,
                      reason: "أُلغي من جدول السلف قبل الصرف",
                    });
                  }
                }}
                disabled={!can("hrEnterprise.loans.cancel") || busyReq}
              >
                <X className="size-3.5" aria-hidden /> إلغاء الطلب
              </button>
            </div>
          );
        }
        const canPrintReceipt =
          r.financiallyDisbursed && r.receiptId != null && Number(r.receiptId) > 0;
        const canDeferLoan =
          can("payroll.deferInstallment", canGrant) &&
          r.financiallyDisbursed &&
          r.status === "ACTIVE" &&
          r.sourceType === "INSTALLMENT_LOAN" &&
          D(r.remaining).gt(0);
        const isSystemShortage = isSystemShortageAdvance(r);
        const canWaiveShortage =
          isOwner &&
          can("payroll.advanceWaiveShortage", canGrant) &&
          r.status === "ACTIVE" &&
          D(r.remaining).gt(0) &&
          isSystemShortage;
        const cancellable =
          !isSystemShortage &&
          can("payroll.advanceCancel", canGrant) &&
          r.status === "ACTIVE" &&
          D(r.remaining).eq(D(r.amount));
        // سلفةٌ نشطة بدأ الخصم فيها: نُظهر «—» بتوضيح — لا نتركها فارغة صامتاً.
        const partiallyDeducted =
          r.status === "ACTIVE" && !D(r.remaining).eq(D(r.amount));
        if (canPrintReceipt || canDeferLoan || canWaiveShortage || cancellable) {
          return (
            <div className="flex flex-wrap items-center gap-2">
              {canPrintReceipt && (
                <>
                  <button
                    type="button"
                    className="text-xs text-foreground font-medium hover:underline inline-flex items-center gap-1"
                    title="طباعة سند الصرف حرارياً 80مم"
                    onClick={() => void printVoucher(Number(r.receiptId), undefined, "thermal")}
                  >
                    <Receipt className="size-3.5" aria-hidden /> 80مم
                  </button>
                  <button
                    type="button"
                    className="text-xs text-foreground font-medium hover:underline inline-flex items-center gap-1"
                    title="طباعة سند الصرف A4"
                    onClick={() => void printVoucher(Number(r.receiptId), undefined, "a4")}
                  >
                    <Printer className="size-3.5" aria-hidden /> A4
                  </button>
                </>
              )}
              {canDeferLoan && (
                <button
                  type="button"
                  className="text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
                  onClick={() =>
                    setDeferTarget({
                      advanceId: Number(r.id),
                      employeeName: r.employeeName,
                      amount: String(r.amount),
                      remaining: String(r.remaining),
                      monthlyDeduction: r.monthlyDeduction,
                      deferredForPeriod: r.deferredForPeriod ?? null,
                    })
                  }
                >
                  <CalendarClock className="size-3.5" aria-hidden /> تأجيل قسط شهر
                </button>
              )}
              {canWaiveShortage && (
                <button
                  type="button"
                  className="text-xs text-destructive font-medium hover:underline inline-flex items-center gap-1"
                  onClick={() =>
                    setWaiverTarget({
                      advanceId: Number(r.id),
                      employeeName: r.employeeName,
                      remaining: String(r.remaining),
                      receiptReferenceNumber: r.receiptReferenceNumber,
                    })
                  }
                >
                  <ShieldAlert className="size-3.5" aria-hidden /> إعفاء العجز
                </button>
              )}
              {cancellable && (
                <button
                  type="button"
                  className="text-xs text-destructive font-medium hover:underline inline-flex items-center gap-1"
                  onClick={async () => {
                    const ok = await confirm({
                      variant: "danger",
                      title: `إلغاء سلفة ${r.employeeName}`,
                      description: r.voucherNumber
                        ? `تُلغى السلفة (${iqd(r.amount)} د.ع) مباشرةً فقط إن كان سند صرفها ${r.voucherNumber} غير سارٍ (معكوس أو مرفوض مسبقاً). إن كان السند سارياً (الحالة المعتادة لسلفةٍ صُرفت نقداً)، تُرفض المحاولة وتُطالَب بإلغاء السند ${r.voucherNumber} أولاً من شاشة السندات — يعتمده مراجعٌ آخر، وعندها تُلغى هذه السلفة تلقائياً معه.`
                        : `تُلغى السلفة (${iqd(r.amount)} د.ع) قبل أي خصم — لا سند صرفٍ مرتبط بها.`,
                      confirmText: "إلغاء السلفة",
                    });
                    if (ok) cancelM.mutate({ advanceId: Number(r.id) });
                  }}
                  disabled={!can("payroll.advanceCancel") || cancelM.isPending}
                >
                  <X className="size-3.5" aria-hidden /> إلغاء
                </button>
              )}
            </div>
          );
        }
        if (partiallyDeducted) {
          return (
            <span
              className="text-xs text-muted-foreground"
              // Codex P1 (٢٤/٨): «سلفة معاكسة» نصيحةٌ ضارّة — grantAdvance يقبل موجباً فقط
              // ⇒ يُنشئ سنداً نقدياً OUT جديداً فيزيد الدين. المسار الصحيح: لوحةُ السداد
              // اليدويّ تحت الجدول (EmployeeAdvanceRepaymentPanel) أو الخصمُ المستمرّ.
              title="لا يُلغى بعد بدء الخصم — يُكمَل الاستيفاء بالخصم الشهريّ من الرواتب، أو بسداد يدويّ من لوحة السداد أسفل الجدول"
            >
              —
            </span>
          );
        }
        return null;
      },
    },
  ];

  return (
    <div className="space-y-2.5">
      <PendingAdvanceRequestsQueue
        branchId={effectiveBranchId}
        isOwner={isOwner}
        currentUserId={me.data?.id != null ? Number(me.data.id) : null}
        currentUserName={me.data?.name ?? null}
        branchMap={branchMap}
        canApproveAndDisburse={canApproveAndDisburse}
        canReview={canReviewQueue}
        onChanged={refresh}
      />

      <Card>
        <CardHeader className="px-3.5 py-2.5">
          <ListToolbar
            title={
              <span className="flex items-center gap-2 text-base font-semibold">
                <HandCoins className="size-4 text-primary" aria-hidden />
                سلف الموظفين
              </span>
            }
            pageTitle
            add={
              canGrant
                ? { onClick: () => setGrantOpen(true), label: "منح سلفة" }
                : undefined
            }
            printLabel="طباعة كشف سلف الموظفين"
            printDisabled={filtered.length === 0}
            onPrint={() => {
              const opened = printReportDoc({
                title: "كشف سلف وقروض الموظفين",
                orientation: "landscape",
                headerExtra: [
                  { label: "الشهر", value: ignorePeriodFilter ? "كل الأشهر" : period || "كل الأشهر" },
                  { label: "الحالة", value: status ? (STATUS_LABEL[status] ?? status) : "كل الحالات" },
                  { label: "الفرع", value: effectiveBranchId ? (branchMap.get(effectiveBranchId) ?? `فرع #${effectiveBranchId}`) : "كل الفروع" },
                  { label: "العدد", value: String(filtered.length) },
                ],
                columns: [
                  { key: "employee", label: "الموظف" },
                  { key: "branch", label: "الفرع" },
                  { key: "voucher", label: "رقم السند" },
                  { key: "classification", label: "التصنيف / شهر الخصم" },
                  { key: "amount", label: "المبلغ", align: "left" },
                  { key: "remaining", label: "المتبقي", align: "left" },
                  { key: "date", label: "التاريخ" },
                  { key: "status", label: "الحالة" },
                ],
                rows: filtered.map((r) => ({
                  employee: r.employeeName,
                  branch: r.branchName ?? "—",
                  voucher: r.voucherNumber ?? "—",
                  classification: advanceClassificationLabel(r),
                  amount: `${iqd(r.amount)} د.ع`,
                  remaining: r.financiallyDisbursed ? `${iqd(r.remaining)} د.ع` : "لم يُصرف",
                  date: fmtDate(r.grantedAt),
                  status: STATUS_LABEL[r.status] ?? r.status,
                })),
                summary: [
                  { label: "طلبات لم تُصرف", value: `${iqd(summary.requestedUndisbursed.amount)} د.ع (${summary.requestedUndisbursed.count})` },
                  { label: "مصروف فعلياً", value: `${iqd(summary.disbursed.amount)} د.ع (${summary.disbursed.count})` },
                  { label: "مُسوّى من المصروف", value: `${iqd(summary.settled.amount)} د.ع (${summary.settled.count})` },
                  { label: "إجمالي الرصيد القائم", value: `${iqd(summary.outstanding.amount)} د.ع`, bold: true, large: true },
                ],
                tafqit: D(summary.outstanding.amount).gt(0)
                  ? formatArabicMoneyWords(summary.outstanding.amount)
                  : null,
                signatures: [
                  { label: "إدارة الموارد البشرية" },
                  { label: "المحاسب / المراجع" },
                  { label: "المدير المفوّض" },
                ],
              });
              if (!opened) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
            }}
            count={filtered.length}
            loading={listQ.isLoading}
            // ٢٤/٨ (Codex P2 على PR #760): لا `autoFocus` — الصفحةُ تبويبٌ داخل HrHub.
            search={{
              value: q,
              onChange: setQ,
              placeholder: "بحث باسم الموظف أو رقم السند…",
            }}
            activeFilterCount={
              (status ? 1 : 0) +
              (empFilter ? 1 : 0) +
              (branchFilter ? 1 : 0) +
              (period && period !== currentBaghdadMonth() ? 1 : 0)
            }
            onResetFilters={() => {
              setQ("");
              setStatus("");
              setEmpFilter("");
              setBranchFilter("");
              setPeriod(currentBaghdadMonth());
            }}
            onRefresh={() => void refresh()}
            refreshing={listQ.isFetching}
            exportSpec={{
              filename: `سلف-الموظفين-${period || "كل-الأشهر"}`,
              rows: filtered,
              formats: ["xlsx", "csv"],
              columns: [
                { key: "employeeName", header: "الموظف" },
                {
                  key: "branchName",
                  header: "الفرع",
                  map: (r) => r.branchName ?? "",
                },
                {
                  key: "amount",
                  header: "المبلغ",
                  map: (r) => toExcelMoney(r.amount),
                },
                {
                  key: "remaining",
                  header: "المتبقّي",
                  map: (r) => toExcelMoney(r.remaining),
                },
                {
                  key: "payrollPeriod",
                  header: "التصنيف / شهر الخصم",
                  map: advanceClassificationLabel,
                },
                {
                  key: "voucherNumber",
                  header: "سند الصرف",
                  map: (r) => r.voucherNumber ?? "",
                },
                {
                  key: "grantedAt",
                  header: "التاريخ",
                  map: (r) => fmtDate(r.grantedAt),
                },
                {
                  key: "status",
                  header: "الحالة",
                  map: (r) => STATUS_LABEL[r.status] ?? r.status,
                },
              ],
            }}
            filters={
              <div className="flex items-end gap-2 flex-wrap">
                <FilterField label="الشهر">
                  <Input
                    type="month"
                    className="h-9 w-36"
                    value={ignorePeriodFilter ? "" : period}
                    onChange={(event) => setPeriod(event.target.value)}
                    aria-label="شهر السلف"
                    disabled={ignorePeriodFilter}
                    title={
                      status === "EXPIRED"
                        ? "يعرض جميع طلبات الأشهر السابقة المنتهية"
                        : status === "LEGACY_UNCLASSIFIED"
                          ? "السجلات التاريخية غير مقيدة بشهر"
                          : undefined
                    }
                  />
                </FilterField>
                <FilterField label="الحالة">
                  <AppSelect
                    className="h-9"
                    value={status}
                    onValueChange={(next) => setStatus(next as typeof status)}
                    aria-label="حالة السلفة"
                  >
                    <option value="">كل الحالات</option>
                    <option value="ACTIVE">نشطة</option>
                    <option value="PENDING_APPROVAL">بانتظار الاعتماد</option>
                    <option value="APPROVED">معتمدة ولم تُصرف</option>
                    <option value="REJECTED">مرفوضة</option>
                    <option value="EXPIRED">منتهية الشهر</option>
                    <option value="LEGACY_UNCLASSIFIED">
                      تاريخية غير مصنفة
                    </option>
                    <option value="SETTLED">مسوّاة</option>
                    <option value="CANCELLED">ملغاة</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="الموظف">
                  <AppSelect
                    className="h-9"
                    value={empFilter}
                    onValueChange={(next) => setEmpFilter(next)}
                    aria-label="الموظف"
                  >
                    <option value="">كل الموظفين</option>
                    {allEmployees.map((m) => (
                      <option key={m.id} value={String(m.id)}>
                        {m.name}
                      </option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="الفرع">
                  <ScopedBranchSelect
                    className="h-9"
                    ariaLabel="الفرع"
                    user={branchActor}
                    branches={branchesQ.data}
                    value={branchFilter}
                    onValueChange={setBranchFilter}
                    allOptionLabel="كل الفروع"
                  />
                </FilterField>
              </div>
            }
          />
          {status === "LEGACY_UNCLASSIFIED" && (
            <p className="mt-2 text-xs text-muted-foreground">
              سجلات تاريخية غير مصنفة من جميع الأشهر؛ تبقى منفصلة عن خصم الراتب حتى المطابقة.
            </p>
          )}
          {!listQ.isLoading && (
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border/80 bg-muted/25 px-3 py-1.5 text-xs">
              {(
                [
                  {
                    key: "requestedUndisbursed",
                    label: "طلبات لم تُصرف",
                    hint: "معلّقة أو معتمدة بلا أثر مالي",
                  },
                  {
                    key: "disbursed",
                    label: "مصروف فعلياً",
                    hint: "غير الملغى وغير التاريخي",
                  },
                  {
                    key: "settled",
                    label: "مُسوّى من المصروف",
                    hint: "يشمل السداد الجزئي",
                  },
                  {
                    key: "outstanding",
                    label: "رصيد قائم",
                    hint: "المتبقّي واجب الاستيفاء",
                  },
                  {
                    key: "legacyReview",
                    label: "تاريخي للمراجعة",
                    hint: "معزول عن الأرقام المؤكدة",
                  },
                ] as const
              ).map((item, idx) => {
                const bucket = summary[item.key];
                return (
                  <div key={item.key} className="flex items-center gap-1.5" title={item.hint}>
                    {idx > 0 && <span className="text-border me-1" aria-hidden>|</span>}
                    <span className="text-muted-foreground">{item.label}:</span>
                    <bdi dir="ltr" className="font-extrabold tabular-nums text-foreground">
                      {iqd(bucket.amount)}
                    </bdi>
                    <span className="text-muted-foreground">د.ع</span>
                    <span className="rounded bg-background/80 px-1.5 py-0.5 text-2xs font-semibold tabular-nums text-muted-foreground border border-border/60">
                      {bucket.count}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </CardHeader>
        <CardContent className="p-0">
          {/* البحث في ListToolbar أعلاه (يغذّي `filtered`) ⇒ `searchable={false}` وإلّا ظهر حقلا بحث.
              و`externalFiltersActive` = «للقائمة الأصل صفوفٌ لكن المعروض فارغ» ⇒ الفراغُ سببه
              البحث لا خلوّ السجلّ — نفس تمييز الرسالتين في الجدول الخامّ. */}
          <DataTable<AdvanceRow>
            getRowId={(r) => r.rowKey}
            columns={columns}
            data={filtered}
            searchable={false}
            externalFiltersActive={rows.length > 0}
            /* ٢/٩ — استعادةُ سلوك الجدول الخامّ: كان يعرض **كلّ** صفوف `filtered` داخل
               `ScrollTableShell` (تمريرٌ داخليّ بترويسةٍ لاصقة) بلا ترقيمٍ إطلاقاً. وبالتحويل
               وَرِث افتراضَ `DataTable` (٥٠ صفّاً/صفحة) فصارت السلفُ بعد الخمسين خلف صفحةٍ
               ثانية — ترقيمٌ لم تطلبه الشاشة ويُربك قارئها: العدُّ والمجاميع في الترويسة
               محسوبان على `filtered` كاملةً، فصفحةٌ جزئيّة تحت مجموعٍ كلّيّ تُوحي أنّ المعروض
               هو المحسوب. و`bounded` الافتراضيّة تُبقي التمرير الداخليّ نفسه، فلا تنمو الصفحة.
               نفس اختيار أشقّائها في هذه الموجة (`Leaves` و`Payroll`). */
            pageSize={Infinity}
            loading={listQ.isLoading}
            errorState={{
              isError: listQ.isError,
              message: listQ.error?.message,
              onRetry: () => void listQ.refetch(),
            }}
            emptyState={
              period
                ? "لا توجد سلف في هذا الشهر. يمكنك اختيار شهر سابق لعرض السجل المحفوظ."
                : "لا سلف بعد. سجّل طلب سلفة للبدء."
            }
            emptyFilteredState="لا نتائج مطابقة للبحث."
          />
        </CardContent>
      </Card>

      <EmployeeAdvanceRepaymentPanel />

      <AdvanceGrantDialog
        open={grantOpen}
        isOwner={isOwner}
        onClose={() => setGrantOpen(false)}
        onDone={() => {
          setPeriod(currentBaghdadMonth());
          void refresh();
        }}
      />

      {disburseTarget && (
        <AdvanceDisburseDialog
          open={!!disburseTarget}
          target={disburseTarget}
          isOwner={isOwner}
          onClose={() => setDisburseTarget(null)}
          onDisbursed={refresh}
        />
      )}

      {expiredTarget && (
        <ExpiredAdvanceRemediationDialog
          open={!!expiredTarget}
          target={expiredTarget}
          isOwner={isOwner}
          onClose={() => setExpiredTarget(null)}
          onResolved={refresh}
        />
      )}

      <DeferLoanInstallmentDialog
        open={!!deferTarget}
        target={deferTarget}
        defaultPeriod={period || undefined}
        onClose={() => setDeferTarget(null)}
        onDeferred={refresh}
      />

      <ShortageAdvanceWaiverDialog
        target={waiverTarget}
        onClose={() => setWaiverTarget(null)}
        onWaived={refresh}
      />
    </div>
  );
}
