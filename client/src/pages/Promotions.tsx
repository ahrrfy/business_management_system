/* ============================================================================
 * شاشة الترقيات وإنهاء الخدمات — وحدة الموارد البشرية (client/src/pages/Promotions.tsx)
 * تبويبان: «الترقيات» (جدول + اعتماد المعلّقة + نافذة ترقية) و«إنهاء الخدمات»
 * (جدول + إكمال المعلّق + نافذة إنهاء بالمقاصة الشاملة وسكك الدفع الموحدة).
 * ========================================================================== */
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { RowActions } from "@/components/list/RowActions";
import { ListToolbar } from "@/components/list/ListToolbar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { D } from "@/lib/money";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import {
  EMPTY_TERMINATION_SETTLEMENT,
  TERMINATION_PAYMENT_METHOD_LABEL,
  terminationSettlementTotal,
  validateTerminationSettlement,
  type ExcessDebtHandlingMode,
  type TerminationSettlementBreakdown,
} from "@/lib/terminationSettlement";
import { printTerminationSettlement, printTerminationSettlementThermal } from "@/lib/printing/printTerminationSettlement";
import { printReportDoc } from "@/lib/printing/reportDoc";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { PromotionFormDialog } from "@/components/hr/PromotionFormDialog";
import { PromotionsListSection } from "@/components/hr/PromotionsListSection";
import { RetroactiveTerminationBanner } from "@/components/hr/RetroactiveTerminationBanner";
import { TerminationBreakdownFields } from "@/components/hr/TerminationBreakdownFields";
import {
  TerminationReversalDialog,
  type TerminationReverseTarget,
} from "@/components/hr/TerminationReversalDialog";
import { baghdadTodayYmd, TERMINATION_TYPES } from "@shared/hr";
import { CheckCircle2, Printer, RotateCcw, TrendingUp, UserMinus, Wallet } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";

const today = () => baghdadTodayYmd();

type PromoRow = RouterOutputs["promotions"]["listPromotions"][number];
type TermRow = RouterOutputs["promotions"]["listTerminations"][number];

const termStatusCls: Record<string, string> = { completed: "badge-status-cancelled", pending: "badge-status-pending" };
const termStatusLabel = (s: string) => (s === "completed" ? "مكتملة" : "قيد التنفيذ");
const eventTime = (value?: Date | string | null) => (value ? new Date(value).getTime() : Number.NEGATIVE_INFINITY);
const terminationPaymentIsOutstanding = (t: {
  latestSettlementPaymentEventKind?: "SALARY_PAYMENT" | "SALARY_PAYMENT_RETURN" | null;
  settlementPaidAt?: Date | string | null;
  settlementPaymentReturnedAt?: Date | string | null;
}) =>
  t.latestSettlementPaymentEventKind != null
    ? t.latestSettlementPaymentEventKind === "SALARY_PAYMENT"
    : eventTime(t.settlementPaidAt) > eventTime(t.settlementPaymentReturnedAt);
const terminationFinancialStatus = (t: {
  status: string;
  recognizedAt?: Date | string | null;
  latestSettlementPaymentEventKind?: "SALARY_PAYMENT" | "SALARY_PAYMENT_RETURN" | null;
  latestSettlementVoucherApprovalStatus?: "APPROVED" | "PENDING_APPROVAL" | "REJECTED" | null;
  latestSettlementVoucherStatus?: "PENDING" | "COMPLETED" | "FAILED" | "REVERSED" | null;
  settlementPaidAt?: Date | string | null;
  settlementPaymentReturnedAt?: Date | string | null;
  recognitionReversedAt?: Date | string | null;
}) => {
  if (t.status !== "completed") return "قيد التنفيذ";
  if (t.recognitionReversedAt) return "عُكس الاستحقاق";
  if (terminationPaymentIsOutstanding(t)) return "مصروفة";
  if (t.settlementPaymentReturnedAt) return "أُعيد مبلغ الصرف";
  if (
    t.latestSettlementVoucherApprovalStatus === "REJECTED" ||
    t.latestSettlementVoucherStatus === "REVERSED" ||
    t.latestSettlementVoucherStatus === "FAILED"
  ) {
    return "رُفض أو أُلغي سند الصرف — بانتظار إعادة الإصدار";
  }
  if (t.recognizedAt) return "مثبتة — بانتظار الصرف";
  return "مكتملة تاريخياً — تحتاج مراجعة";
};

function EmpCell({ name, color, photoUrl }: { name: string; color?: string | null; photoUrl?: string | null }) {
  return (
    <div className="flex items-center gap-2">
      <EmpAvatar name={name} color={color} photoUrl={photoUrl} sizePx={28} />
      <span className="text-[13px] font-medium">{name}</span>
    </div>
  );
}

export default function Promotions() {
  const search = useSearch();
  const [tab, setTab] = useState(() =>
    new URLSearchParams(search).get("sub") === "terminations" ? "terminations" : "promotions",
  );
  const [query, setQuery] = useState("");
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;

  const promotions = trpc.promotions.listPromotions.useQuery();
  const terminations = trpc.promotions.listTerminations.useQuery();
  // يشمل الموظفين الفعّالين ومن هم في إجازة ("active" + "leave") دون المنتهية خدمتهم.
  const employees = trpc.employees.list.useQuery({ limit: 500 });
  const activeEmps = useMemo(
    () => (employees.data?.rows ?? []).filter((e) => e.employmentStatus !== "terminated"),
    [employees.data?.rows],
  );

  const [promoOpen, setPromoOpen] = useState(false);

  /* ===== نافذة إنهاء الخدمة ===== */
  const [termOpen, setTermOpen] = useState(false);
  const [tEmp, setTEmp] = useState("");
  const [tType, setTType] = useState<string>(TERMINATION_TYPES[0]);
  const [tLastDay, setTLastDay] = useState(today());
  const [tBreakdown, setTBreakdown] = useState<TerminationSettlementBreakdown>(
    EMPTY_TERMINATION_SETTLEMENT,
  );
  const [tPaymentRail, setTPaymentRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(false),
  );
  const [tExcessDebtHandling, setTExcessDebtHandling] = useState<ExcessDebtHandlingMode | "">("");
  const [tExcessDebtWaiverReason, setTExcessDebtWaiverReason] = useState("");
  const [tEvidenceNote, setTEvidenceNote] = useState("");
  const [tZeroAmountsAttested, setTZeroAmountsAttested] = useState(false);
  const [tReason, setTReason] = useState("");
  const [editingTermId, setEditingTermId] = useState<number | null>(null);
  const selectedTermEmp = useMemo(() => activeEmps.find((e) => String(e.id) === tEmp), [activeEmps, tEmp]);

  const subIntentRef = useRef<string | null>(null);
  const empIntentRef = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("sub") !== "terminations") return;
    if (subIntentRef.current !== search) { subIntentRef.current = search; setTab("terminations"); }
    const wanted = params.get("employee");
    if (!wanted || empIntentRef.current === search) return;
    if (!employees.isSuccess) return;
    if (!terminations.isSuccess) return;
    empIntentRef.current = search;
    const existingPending = (terminations.data ?? []).find(
      (t) => String(t.employeeId) === wanted && t.status === "pending",
    );
    if (existingPending) {
      setQuery(existingPending.employeeName);
      setTermOpen(false);
      return;
    }
    const match = activeEmps.find((e) => String(e.id) === wanted);
    if (!match) {
      notify.err("هذا الموظف غير مُدرَج في قائمة إنهاء الخدمة (تشمل الفعّالين وفي إجازة فقط) — راجع حالته أو اختره يدوياً.");
      return;
    }
    setTEmp(String(match.id));
    setTermOpen(true);
  }, [search, employees.isSuccess, terminations.isSuccess, terminations.data, activeEmps]);

  useEffect(() => {
    if (termOpen && editingTermId == null) {
      setTPaymentRail((prev) =>
        prev.paymentMethod === "CASH" && prev.shiftId == null && prev.cashBucket == null
          ? createInitialEmployeePaymentRailValue(isOwner)
          : prev,
      );
    }
  }, [termOpen, editingTermId, isOwner]);

  const tSettlement = terminationSettlementTotal(tBreakdown);
  const tPositiveSettlement = D(tSettlement).gt(0);

  const wageStatement = trpc.attendance.employeeStatement.useQuery(
    { employeeId: Number(tEmp), period: tLastDay.slice(0, 7), employmentEndOverride: tLastDay },
    { enabled: Boolean(tEmp) && /^\d{4}-\d{2}-\d{2}$/.test(tLastDay) },
  );
  const expectedWage = wageStatement.data?.expectedEarnedGrossWages ?? null;
  const enteredWage = tBreakdown.earnedGrossWages.trim();
  const wageGap = expectedWage && enteredWage ? D(expectedWage).minus(D(enteredWage)).abs() : null;
  const wageDiverged = wageGap != null && wageGap.gt(1000);
  const wagePlannedAhead = tLastDay > today();
  const wageEnforced = wageDiverged && !wagePlannedAhead && wageStatement.data?.dueBasis === "attendance";
  const [tWageReason, setTWageReason] = useState("");
  const [reverseTarget, setReverseTarget] = useState<TerminationReverseTarget | null>(null);
  const [retroConflict, setRetroConflict] = useState<{ employeeId: number; lastPeriod: string; message: string } | null>(null);
  const completingTermRef = useRef<{ employeeId: number; lastPeriod: string } | null>(null);
  const creatingTermRef = useRef<{ employeeId: number; lastPeriod: string } | null>(null);

  const resetTerm = () => {
    setEditingTermId(null);
    setTEmp(""); setTType(TERMINATION_TYPES[0]); setTLastDay(today()); setTBreakdown(EMPTY_TERMINATION_SETTLEMENT);
    setTPaymentRail(createInitialEmployeePaymentRailValue(isOwner));
    setTExcessDebtHandling(""); setTExcessDebtWaiverReason("");
    setTEvidenceNote(""); setTZeroAmountsAttested(false); setTReason(""); setTWageReason("");
  };
  const createTerm = trpc.promotions.createTermination.useMutation({
    onSuccess: async () => {
      setRetroConflict(null);
      notify.ok("سُجّل إجراء إنهاء الخدمة بنجاح");
      setTermOpen(false);
      resetTerm();
      await Promise.all([
        utils.promotions.listTerminations.invalidate(),
        utils.employees.list.invalidate(),
        utils.payroll.preflightReadiness.invalidate(),
      ]);
    },
    onError: (e) => {
      notify.err(e);
      if (
        creatingTermRef.current &&
        (e.message.includes("المعالجة التصحيحية") ||
          e.message.includes("توجد رواتب معتمدة أو مدفوعة") ||
          e.message.includes("أجور شهر إنهاء الخدمة مثبتة"))
      ) {
        setRetroConflict({ ...creatingTermRef.current, message: e.message });
        setTermOpen(false);
      }
    },
  });
  const updateTerm = trpc.promotions.updateTermination.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحديث بيانات انهاء الخدمة المعلق");
      setTermOpen(false);
      resetTerm();
      await Promise.all([
        utils.promotions.listTerminations.invalidate(),
        utils.payroll.preflightReadiness.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const cancelTerm = trpc.promotions.cancelTermination.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغي إجراء إنهاء الخدمة المعلّق دون تعديل الحالة الوظيفية الحالية");
      await Promise.all([
        utils.promotions.listTerminations.invalidate(),
        utils.employees.list.invalidate(),
        utils.payroll.preflightReadiness.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const completeTerm = trpc.promotions.completeTermination.useMutation({
    onSuccess: async (data) => {
      setRetroConflict(null);
      const sideEffects = [
        data?.userDisabled ? "وعُطِّل حساب دخوله للنظام" : null,
        data?.deviceLinksReleased ? `وحُدَّ ربطه بجهاز الحضور بيوم العمل الأخير (${data.deviceLinksReleased})` : null,
      ].filter(Boolean).join(" ");
      const suffix = sideEffects ? ` — ${sideEffects}` : "";
      if (data?.settlementVoucher) {
        notify.ok(`اكتمل إنهاء الخدمة${suffix}. أُنشئ سند التسوية واعتمد تلقائياً (${data.settlementVoucher.voucherNumber}).`);
      } else {
        notify.ok(`اكتمل إنهاء الخدمة وأُنهيت خدمة الموظف${suffix}`);
      }
      await Promise.all([
        utils.promotions.listTerminations.invalidate(),
        utils.employees.list.invalidate(),
        utils.payroll.preflightReadiness.invalidate(),
      ]);
    },
    onError: (e) => {
      notify.err(e);
      if (completingTermRef.current && (e.message.includes("المعالجة التصحيحية") || e.message.includes("توجد رواتب معتمدة أو مدفوعة") || e.message.includes("أجور شهر إنهاء الخدمة مثبتة"))) {
        setRetroConflict({ ...completingTermRef.current, message: e.message });
      }
    },
  });
  const reversePayment = trpc.promotions.reverseTerminationPayment.useMutation({
    onSuccess: async (data) => {
      notify.ok(data.replayed
        ? "إعادة مبلغ التسوية مسجّلة مسبقاً."
        : "سُجّلت إعادة المبلغ وأعيد فتح الالتزام. يمكنك إعادة إصدار الصرف أو عكس الاستحقاق.");
      setReverseTarget(null);
      await utils.promotions.listTerminations.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const reverseRecognition = trpc.promotions.reverseTerminationRecognition.useMutation({
    onSuccess: async () => {
      notify.ok("عُكس استحقاق التسوية بقيد مستقل وأعيد مخصص نهاية الخدمة إلى مصادره.");
      setReverseTarget(null);
      await utils.promotions.listTerminations.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const reissuePayment = trpc.promotions.reissueTerminationPayment.useMutation({
    onSuccess: async (data) => {
      notify.ok(data.replayed
        ? `طلب الصرف ما زال معلقاً (${data.voucherNumber}).`
        : `أُعيد إصدار سند الصرف واعتمده المالك تلقائياً (${data.voucherNumber}).`);
      setReverseTarget(null);
      await utils.promotions.listTerminations.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const submitTerm = () => {
    if (!tEmp) return notify.warn("اختر الموظف");
    const breakdownError = validateTerminationSettlement(tBreakdown);
    if (breakdownError) return notify.warn(breakdownError);
    if (tPositiveSettlement && !isEmployeePaymentRailValid(tPaymentRail)) {
      return notify.warn(
        tPaymentRail.paymentMethod === "CASH"
          ? "حدّد مصدر النقد (خزينة الفرع أو درج وردية مفتوحة صالحة)."
          : tPaymentRail.paymentMethod === "CARD"
            ? "مرجع البطاقة يجب أن يكون آخر أربعة أرقام منها."
            : "رقم مرجع التحويل/المحفظة إلزامي للتسوية غير النقدية.",
      );
    }
    if (tExcessDebtHandling === "WRITE_OFF_WITH_WAIVER" && tExcessDebtWaiverReason.trim().length < 5) {
      return notify.warn("اكتب سبب الإعفاء المعتمد لفائض الدين (5 أحرف على الأقل).");
    }
    if (tEvidenceNote.trim().length < 10) {
      return notify.warn("اكتب مرجع المراجعة البشرية ومصدر القيم (10 أحرف على الأقل).");
    }
    if (!tZeroAmountsAttested) {
      return notify.warn("يجب الإقرار بأن القيم الصفرية مقصودة ومراجعة.");
    }
    const commonPayload = {
      terminationType: tType as (typeof TERMINATION_TYPES)[number],
      lastDay: tLastDay,
      breakdown: {
        earnedGrossWages: tBreakdown.earnedGrossWages.trim() || undefined,
        wageReductions: tBreakdown.wageReductions.trim() || undefined,
        advanceRecovery: tBreakdown.advanceRecovery.trim() || undefined,
        penaltyRecovery: tBreakdown.penaltyRecovery.trim() || undefined,
        commissionClawbackRecovery: tBreakdown.commissionClawbackRecovery.trim() || undefined,
        incomeTax: tBreakdown.incomeTax.trim() || undefined,
        employeeSocialSecurity: tBreakdown.employeeSocialSecurity.trim() || undefined,
        employerSocialSecurity: tBreakdown.employerSocialSecurity.trim() || undefined,
        leaveCompensation: tBreakdown.leaveCompensation.trim() || undefined,
        noticeCompensation: tBreakdown.noticeCompensation.trim() || undefined,
        eosBenefit: tBreakdown.eosBenefit.trim() || undefined,
        otherSettlement: tBreakdown.otherSettlement.trim() || undefined,
        otherSettlementLabel: tBreakdown.otherSettlementLabel.trim() || undefined,
      },
      paymentMethod: tPaymentRail.paymentMethod,
      cashBucket: tPaymentRail.paymentMethod === "CASH" ? tPaymentRail.cashBucket : null,
      shiftId: tPaymentRail.paymentMethod === "CASH" && tPaymentRail.cashBucket === "DRAWER" ? tPaymentRail.shiftId : null,
      cardLastFour: tPaymentRail.paymentMethod === "CARD" && tPaymentRail.cardLastFour.trim() ? tPaymentRail.cardLastFour.trim() : undefined,
      paymentReference: tPaymentRail.referenceNumber.trim() || undefined,
      excessDebtHandling: tExcessDebtHandling || undefined,
      excessDebtWaiverReason: tExcessDebtHandling === "WRITE_OFF_WITH_WAIVER" ? tExcessDebtWaiverReason.trim() : undefined,
      settlementEvidenceNote: tEvidenceNote.trim(),
      zeroAmountsAttested: true as const,
      reason: tReason.trim() || undefined,
      wageDivergenceReason: tWageReason.trim() || undefined,
    };
    if (editingTermId != null) {
      updateTerm.mutate({ id: editingTermId, ...commonPayload });
      return;
    }
    creatingTermRef.current = {
      employeeId: Number(tEmp),
      lastPeriod: tLastDay.slice(0, 7),
    };
    createTerm.mutate({
      employeeId: Number(tEmp),
      ...commonPayload,
    });
  };

  const promoRows: PromoRow[] = promotions.data ?? [];
  const termRows: TermRow[] = terminations.data ?? [];
  const filteredTerms = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    return q ? termRows.filter((t) => [t.employeeName, t.terminationType, t.reason, termStatusLabel(t.status)].some((v) => String(v ?? "").toLocaleLowerCase("ar").includes(q))) : termRows;
  }, [termRows, query]);

  function printTerminations() {
    printReportDoc({
      title: "سجل إنهاء الخدمات",
      orientation: "landscape",
      headerExtra: [
        { label: "عدد الإجراءات", value: filteredTerms.length.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns: [
        { key: "employeeName", label: "الموظف" },
        { key: "terminationType", label: "نوع الإنهاء" },
        { key: "lastDay", label: "آخر يوم عمل" },
        { key: "settlement", label: "التسوية النهائية", align: "left" },
        { key: "breakdown", label: "تفكيك التسوية" },
        { key: "reason", label: "السبب" },
        { key: "status", label: "الحالة", align: "center" },
      ],
      rows: filteredTerms.map((t) => ({
        employeeName: t.employeeName,
        terminationType: t.terminationType,
        lastDay: t.lastDay,
        settlement: iqd(t.settlement),
        breakdown:
          `إجمالي أجر ${iqd(t.earnedGrossWages)} · تخفيض ${iqd(t.wageReductions)} · سلفة ${iqd(t.advanceRecovery)} · عقوبات ${iqd(t.penaltyRecovery)} · عمولات ${iqd(t.commissionClawbackRecovery)} · ` +
          `ضريبة ${iqd(t.incomeTax)} · ضمان موظف ${iqd(t.employeeSocialSecurity)} · ضمان شركة ${iqd(t.employerSocialSecurity)} · ` +
          `رصيد السلفة بعد التسوية ${iqd(t.remainingAdvanceAtRecognition)} · الرصيد الحالي وقت العرض ${iqd(t.currentRemainingAdvanceBalance)} · ` +
          `إجازات ${iqd(t.leaveCompensation)} · إشعار ${iqd(t.noticeCompensation)} · ` +
          `نهاية خدمة ${iqd(t.eosBenefit)} · آخر ${iqd(t.otherSettlement)}` +
          (t.recognizedAt
            ? ` · من المخصص ${iqd(t.eosProvisionConsumed)} · محرر ${iqd(t.eosProvisionReleased)} · فرق مصروف ${iqd(t.eosExpenseRecognized)}`
            : ""),
        reason: t.reason ?? "—",
        status: terminationFinancialStatus(t),
      })),
      emptyText: "لا إجراءات مطابقة.",
    });
  }

  const termColumns: ColumnDef<TermRow, unknown>[] = [
    {
      id: "employeeName",
      header: "الموظف",
      accessorFn: (t) => t.employeeName,
      meta: { width: "actor" },
      cell: ({ row }) => <EmpCell name={row.original.employeeName} color={row.original.colorTag} photoUrl={row.original.photoUrl} />,
    },
    {
      id: "terminationType",
      header: "نوع الإنهاء",
      accessorFn: (t) => t.terminationType,
      cell: ({ row }) => <span className="text-[13px]">{row.original.terminationType}</span>,
    },
    { id: "lastDay", header: "آخر يوم عمل", accessorFn: (t) => t.lastDay, meta: { kind: "date" }, cell: ({ row }) => row.original.lastDay },
    {
      id: "settlement",
      header: "التسوية النهائية",
      accessorFn: (t) => iqd(t.settlement),
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const t = row.original;
        return (
          <>
            <div className="tabular-nums font-medium" dir="ltr">{iqd(t.settlement)}</div>
            <div className="mt-1 text-2xs leading-4 text-muted-foreground">
              إجمالي أجر {iqd(t.earnedGrossWages)} · تخفيض {iqd(t.wageReductions)} · سلفة {iqd(t.advanceRecovery)} · عقوبات {iqd(t.penaltyRecovery)} · عمولات {iqd(t.commissionClawbackRecovery)}<br />
              ضريبة {iqd(t.incomeTax)} · ضمان موظف {iqd(t.employeeSocialSecurity)} · ضمان شركة {iqd(t.employerSocialSecurity)}<br />
              رصيد السلفة بعد التسوية {iqd(t.remainingAdvanceAtRecognition)}<br />
              <span className="text-muted-foreground">الرصيد الحالي وقت العرض {iqd(t.currentRemainingAdvanceBalance)}</span><br />
              إجازات {iqd(t.leaveCompensation)} · إشعار {iqd(t.noticeCompensation)}<br />
              نهاية خدمة {iqd(t.eosBenefit)} · آخر {iqd(t.otherSettlement)}
            </div>
            {t.recognizedAt && (
              <div className="mt-1 text-2xs text-muted-foreground">
                من المخصص {iqd(t.eosProvisionConsumed)} · محرر {iqd(t.eosProvisionReleased)} · فرق مصروف {iqd(t.eosExpenseRecognized)}
              </div>
            )}
          </>
        );
      },
    },
    {
      id: "reason",
      header: "السبب",
      accessorFn: (t) => t.reason ?? "—",
      meta: { wrap: true },
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.reason ?? "—"}</span>,
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (t) => terminationFinancialStatus(t),
      meta: { kind: "status" },
      cell: ({ row }) => (
        <span className={`inline-flex rounded-full px-2 py-0.5 text-2xs font-medium ${termStatusCls[row.original.status] ?? "bg-muted text-muted-foreground"}`}>
          {terminationFinancialStatus(row.original)}
        </span>
      ),
    },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const t = row.original;
        return (
          <div className="flex items-center gap-1.5">
            {t.status === "pending" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs text-destructive"
                disabled={cancelTerm.isPending}
                onClick={async () => {
                  if (!(await confirm({ variant: "warning", title: "إلغاء إجراء إنهاء الخدمة المعلق", description: `سيُلغى إجراء إنهاء خدمة «${t.employeeName}» المعلّق دون تعديل الحالة الوظيفية الحالية.`, confirmText: "إلغاء الإجراء" }))) return;
                  cancelTerm.mutate({ id: Number(t.id), reason: "إلغاء الإجراء المعلق من شاشة إنهاء الخدمات" });
                }}
              >
                إلغاء
              </Button>
            )}
            <RowActions
              mode="menu"
              actions={[
              {
                key: "print",
                kind: "print",
                label: "طباعة بيان التفكيك (A4)",
                icon: Printer,
                gate: { module: "hr", level: "READ" },
                onSelect: () => {
                  const finStatus = terminationFinancialStatus(t);
                  const ok = printTerminationSettlement({
                    id: t.id,
                    employeeName: t.employeeName,
                    terminationType: t.terminationType,
                    lastDay: t.lastDay,
                    earnedGrossWages: t.earnedGrossWages,
                    wageReductions: t.wageReductions,
                    advanceRecovery: t.advanceRecovery,
                    penaltyRecovery: t.penaltyRecovery,
                    commissionClawbackRecovery: t.commissionClawbackRecovery,
                    incomeTax: t.incomeTax,
                    employeeSocialSecurity: t.employeeSocialSecurity,
                    employerSocialSecurity: t.employerSocialSecurity,
                    leaveCompensation: t.leaveCompensation,
                    noticeCompensation: t.noticeCompensation,
                    eosBenefit: t.eosBenefit,
                    otherSettlement: t.otherSettlement,
                    otherSettlementLabel: t.otherSettlementLabel,
                    evidenceNote: t.settlementEvidenceNote,
                    remainingAdvanceAtRecognition: t.remainingAdvanceAtRecognition,
                    excessDebtHandling: t.excessDebtHandling,
                    excessDebtWaivedAmount: t.excessDebtWaivedAmount,
                    total: t.settlement,
                    paymentMethod: TERMINATION_PAYMENT_METHOD_LABEL[t.settlementPaymentMethod] ?? t.settlementPaymentMethod,
                    status: finStatus,
                    isPaid: finStatus === "مصروفة",
                    reason: t.reason,
                    snapshotHash: t.settlementSnapshotHash,
                  });
                  if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
                },
              },
              {
                key: "print-thermal",
                kind: "print",
                label: "إيصال المخالصة (80مم)",
                icon: Printer,
                gate: { module: "hr", level: "READ" },
                onSelect: () => {
                  const finStatus = terminationFinancialStatus(t);
                  void printTerminationSettlementThermal({
                    id: t.id,
                    employeeName: t.employeeName,
                    terminationType: t.terminationType,
                    lastDay: t.lastDay,
                    earnedGrossWages: t.earnedGrossWages,
                    wageReductions: t.wageReductions,
                    advanceRecovery: t.advanceRecovery,
                    penaltyRecovery: t.penaltyRecovery,
                    commissionClawbackRecovery: t.commissionClawbackRecovery,
                    incomeTax: t.incomeTax,
                    employeeSocialSecurity: t.employeeSocialSecurity,
                    employerSocialSecurity: t.employerSocialSecurity,
                    leaveCompensation: t.leaveCompensation,
                    noticeCompensation: t.noticeCompensation,
                    eosBenefit: t.eosBenefit,
                    otherSettlement: t.otherSettlement,
                    otherSettlementLabel: t.otherSettlementLabel,
                    evidenceNote: t.settlementEvidenceNote,
                    remainingAdvanceAtRecognition: t.remainingAdvanceAtRecognition,
                    excessDebtHandling: t.excessDebtHandling,
                    excessDebtWaivedAmount: t.excessDebtWaivedAmount,
                    total: t.settlement,
                    paymentMethod: TERMINATION_PAYMENT_METHOD_LABEL[t.settlementPaymentMethod] ?? t.settlementPaymentMethod,
                    status: finStatus,
                    isPaid: finStatus === "مصروفة",
                    reason: t.reason,
                    snapshotHash: t.settlementSnapshotHash,
                  }).then((res) => {
                    if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                  }).catch((err) => notify.err(err));
                },
              },
              ...(t.status === "pending" ? [
                {
                  key: "complete",
                  kind: "approve" as const,
                  label: "إكمال",
                  gate: { module: "hr" as const, level: "FULL" as const },
                  disabled: completeTerm.isPending || me.data?.isOwner !== true,
                  disabledReason: completeTerm.isPending
                    ? "جارٍ إكمال إنهاء الخدمة"
                    : "إثبات الاستحقاق يتطلب مالكاً نشطاً",
                  onSelect: async () => {
                    if (!(await confirm({ variant: "danger", title: "إكمال إنهاء الخدمة", description: `إنهاء خدمة «${t.employeeName}» نهائي، سيُستثنى الموظف من المسيّرات. اكتب «إنهاء الخدمة» للتأكيد.`, confirmText: "إنهاء الخدمة", requireText: "إنهاء الخدمة" }))) return;
                    completingTermRef.current = { employeeId: Number(t.employeeId), lastPeriod: String(t.lastDay).slice(0, 7) };
                    completeTerm.mutate({ id: t.id });
                  },
                },
                {
                  key: "edit-pending",
                  kind: "edit" as const,
                  label: "تعديل الإجراء المعلق",
                  gate: { module: "hr" as const, level: "FULL" as const },
                  disabled: updateTerm.isPending,
                  onSelect: () => {
                    setEditingTermId(Number(t.id));
                    setTEmp(String(t.employeeId));
                    setTType(t.terminationType);
                    setTLastDay(String(t.lastDay));
                    setTBreakdown({
                      earnedGrossWages: String(t.earnedGrossWages ?? "0"),
                      wageReductions: String(t.wageReductions ?? "0"),
                      advanceRecovery: String(t.advanceRecovery ?? "0"),
                      penaltyRecovery: String(t.penaltyRecovery ?? "0"),
                      commissionClawbackRecovery: String(t.commissionClawbackRecovery ?? "0"),
                      incomeTax: String(t.incomeTax ?? "0"),
                      employeeSocialSecurity: String(t.employeeSocialSecurity ?? "0"),
                      employerSocialSecurity: String(t.employerSocialSecurity ?? "0"),
                      leaveCompensation: String(t.leaveCompensation ?? "0"),
                      noticeCompensation: String(t.noticeCompensation ?? "0"),
                      eosBenefit: String(t.eosBenefit ?? "0"),
                      otherSettlement: String(t.otherSettlement ?? "0"),
                      otherSettlementLabel: t.otherSettlementLabel ?? "",
                    });
                    const savedMethod = (
                      t.settlementPaymentMethod === "CARD" ||
                      t.settlementPaymentMethod === "TRANSFER" ||
                      t.settlementPaymentMethod === "WALLET"
                        ? t.settlementPaymentMethod
                        : "CASH"
                    ) as EmployeePaymentRailValue["paymentMethod"];
                    const rawSavedRef = String(t.settlementPaymentReference ?? "").trim();
                    let savedRef = "";
                    let savedLast4 = "";
                    if (savedMethod === "CARD" && rawSavedRef) {
                      const combo = rawSavedRef.match(/^(.*)\|CARD4:(\d{4})$/);
                      if (combo) {
                        savedRef = combo[1]?.trim() ?? "";
                        savedLast4 = combo[2] ?? "";
                      } else if (/^\d{4}$/.test(rawSavedRef)) {
                        savedLast4 = rawSavedRef;
                      } else {
                        savedRef = rawSavedRef;
                      }
                    } else if (savedMethod !== "CASH") {
                      savedRef = rawSavedRef;
                    }
                    setTPaymentRail({
                      paymentMethod: savedMethod,
                      cashBucket:
                        savedMethod === "CASH"
                          ? (t.settlementCashBucket === "DRAWER" ? "DRAWER" : "TREASURY")
                          : null,
                      shiftId:
                        savedMethod === "CASH" &&
                        t.settlementCashBucket === "DRAWER" &&
                        t.settlementShiftId != null
                          ? Number(t.settlementShiftId)
                          : null,
                      referenceNumber: savedRef,
                      cardLastFour: savedLast4,
                    });
                    setTExcessDebtHandling((t.excessDebtHandling as typeof tExcessDebtHandling) ?? "");
                    setTEvidenceNote(t.settlementEvidenceNote ?? "");
                    setTZeroAmountsAttested(Boolean(t.zeroAmountsAttested));
                    setTReason(t.reason ?? "");
                    setTermOpen(true);
                  },
                },
                {
                  key: "cancel-pending",
                  kind: "cancel" as const,
                  label: "إلغاء الإجراء المعلق",
                  variant: "destructive" as const,
                  gate: { module: "hr" as const, level: "FULL" as const },
                  disabled: cancelTerm.isPending,
                  onSelect: async () => {
                    if (!(await confirm({ variant: "warning", title: "إلغاء إجراء إنهاء الخدمة المعلق", description: `سيُلغى إجراء إنهاء خدمة «${t.employeeName}» المعلّق دون تعديل الحالة الوظيفية الحالية.`, confirmText: "إلغاء الإجراء" }))) return;
                    cancelTerm.mutate({ id: Number(t.id), reason: "إلغاء الإجراء المعلق من شاشة إنهاء الخدمات" });
                  },
                },
              ] : []),
              ...(t.status === "completed" && terminationPaymentIsOutstanding(t) && !t.recognitionReversedAt ? [{
                key: "reverse-payment",
                kind: "reverse" as const,
                label: "عكس الصرف وإعادة الالتزام",
                icon: RotateCcw,
                gate: { module: "hr" as const, level: "FULL" as const },
                disabled: me.data?.isOwner !== true,
                disabledReason: "عكس الصرف يتطلب مالكاً نشطاً",
                onSelect: () => setReverseTarget({
                  id: t.id,
                  employeeName: t.employeeName,
                  branchId: t.branchId ?? null,
                  settlementAmount: t.settlement,
                  mode: "payment",
                }),
              }] : []),
              ...(t.status === "completed" && t.recognizedAt && D(t.settlement).gt(0) && !terminationPaymentIsOutstanding(t) && !t.recognitionReversedAt ? [{
                key: "reissue-payment",
                kind: "pay" as const,
                label: "إعادة إصدار طلب الصرف",
                icon: Wallet,
                gate: { module: "hr" as const, level: "FULL" as const },
                disabled: me.data?.isOwner !== true,
                disabledReason: "إعادة الإصدار تتطلب مالكاً نشطاً",
                onSelect: () => setReverseTarget({
                  id: t.id,
                  employeeName: t.employeeName,
                  branchId: t.branchId ?? null,
                  settlementAmount: t.settlement,
                  mode: "reissue",
                }),
              }] : []),
              ...(t.status === "completed" && t.recognizedAt && (t.recognitionEventId || D(t.excessDebtWaivedAmount ?? 0).gt(0)) && !terminationPaymentIsOutstanding(t) && !t.recognitionReversedAt ? [{
                key: "reverse-recognition",
                kind: "reverse" as const,
                label: "عكس إثبات الاستحقاق",
                icon: RotateCcw,
                gate: { module: "hr" as const, level: "FULL" as const },
                disabled: me.data?.isOwner !== true,
                disabledReason: "عكس الاستحقاق يتطلب مالكاً نشطاً",
                onSelect: () => setReverseTarget({
                  id: t.id,
                  employeeName: t.employeeName,
                  branchId: t.branchId ?? null,
                  settlementAmount: t.settlement,
                  mode: "recognition",
                }),
              }] : []),
              ]}
            />
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="الترقيات وإنهاء الخدمات"
        description="ترقيات المسمّى والراتب، وإجراءات إنهاء الخدمة مع التسوية النهائية للمستحقات."
        actions={
          tab === "promotions" ? (
            <Button onClick={() => setPromoOpen(true)}><TrendingUp className="size-4 ml-1" /> ترقية موظف</Button>
          ) : (
            <Button className="bg-destructive text-white hover:bg-destructive/90" onClick={() => setTermOpen(true)}><UserMinus className="size-4 ml-1" /> إنهاء خدمة</Button>
          )
        }
      />

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="promotions">الترقيات ({promoRows.length})</TabsTrigger>
          <TabsTrigger value="terminations">إنهاء الخدمات ({termRows.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="promotions">
          <PromotionsListSection
            promoRows={promoRows}
            isLoading={promotions.isLoading}
            isFetching={promotions.isFetching}
            isError={promotions.isError}
            onRefetch={() => void promotions.refetch()}
            query={query}
            onQueryChange={setQuery}
            currentUserId={me.data?.id ?? null}
            isOwner={isOwner}
          />
        </TabsContent>

        <TabsContent value="terminations" className="space-y-3">
          {retroConflict && <RetroactiveTerminationBanner {...retroConflict} onDismiss={() => setRetroConflict(null)} />}
          {terminations.isError ? (
            <Card><CardContent className="p-0">
              <ErrorState message="تعذّر تحميل إنهاءات الخدمة." onRetry={() => terminations.refetch()} />
            </CardContent></Card>
          ) : !terminations.isLoading && termRows.length === 0 ? (
            <Card><CardContent className="py-10 text-center text-muted-foreground">
              <CheckCircle2 className="size-8 mx-auto mb-2 opacity-50" />
              <div>لا إجراءات إنهاء خدمة.</div>
            </CardContent></Card>
          ) : (
            <Card>
              <CardHeader>
                <ListToolbar
                  title="سجل إنهاء الخدمات"
                  count={filteredTerms.length}
                  loading={terminations.isLoading}
                  search={{ value: query, onChange: setQuery, placeholder: "الموظف، نوع الإنهاء، السبب أو الحالة…" }}
                  onResetFilters={() => setQuery("")}
                  onRefresh={() => void terminations.refetch()}
                  refreshing={terminations.isFetching}
                  onPrint={printTerminations}
                  exportSpec={{
                    filename: "إنهاء-الخدمات",
                    rows: filteredTerms,
                    formats: ["xlsx", "csv"],
                    columns: [
                      { key: "employeeName", header: "الموظف" }, { key: "terminationType", header: "نوع الإنهاء" },
                      { key: "lastDay", header: "آخر يوم" },
                      { key: "earnedGrossWages", header: "إجمالي أجور مكتسبة", money: true },
                      { key: "wageReductions", header: "تخفيضات الأجر", money: true },
                      { key: "advanceRecovery", header: "استرداد سلفة", money: true },
                      { key: "penaltyRecovery", header: "استرداد عقوبات", money: true },
                      { key: "commissionClawbackRecovery", header: "استرداد عمولات", money: true },
                      { key: "remainingAdvanceAtRecognition", header: "رصيد السلفة بعد التسوية", money: true },
                      { key: "currentRemainingAdvanceBalance", header: "رصيد السلفة الحالي", money: true },
                      { key: "incomeTax", header: "ضريبة دخل", money: true },
                      { key: "employeeSocialSecurity", header: "ضمان الموظف", money: true },
                      { key: "employerSocialSecurity", header: "ضمان الشركة", money: true },
                      { key: "leaveCompensation", header: "بدل إجازات", money: true },
                      { key: "noticeCompensation", header: "بدل إشعار", money: true },
                      { key: "eosBenefit", header: "نهاية الخدمة", money: true },
                      { key: "otherSettlement", header: "مستحق آخر", money: true },
                      { key: "otherSettlementLabel", header: "تصنيف الآخر" },
                      { key: "settlementEvidenceNote", header: "مرجع المراجعة" },
                      { key: "settlement", header: "إجمالي التسوية", money: true },
                      { key: "eosProvisionConsumed", header: "المخصص المستخدم", money: true },
                      { key: "eosProvisionReleased", header: "المخصص المحرر", money: true },
                      { key: "eosExpenseRecognized", header: "فرق المصروف", money: true },
                      { key: "reason", header: "السبب" },
                      { key: "status", header: "الحالة المالية", map: (t) => terminationFinancialStatus(t) },
                    ],
                  }}
                />
              </CardHeader>
              <CardContent className="p-0">
                <DataTable<TermRow>
                  columns={termColumns}
                  data={filteredTerms}
                  searchable={false}
                  externalFiltersActive={query.trim() !== ""}
                  loading={terminations.isLoading}
                  emptyText="لا إجراءات إنهاء خدمة."
                  emptyFilteredState="لا إجراءات مطابقة للبحث."
                />
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      <PromotionFormDialog open={promoOpen} onOpenChange={setPromoOpen} activeEmps={activeEmps} />

      <Dialog open={termOpen} onOpenChange={(o) => { setTermOpen(o); if (!o) resetTerm(); }}>
        <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader><DialogTitle>{editingTermId != null ? "تعديل إجراء إنهاء خدمة معلق" : "إنهاء خدمة موظف"}</DialogTitle></DialogHeader>
          <div className="rounded-md p-3 mb-1 text-xs flex items-start gap-2 bg-destructive/10 text-destructive">
            <UserMinus className="size-4 mt-0.5 shrink-0" />
            <span>إجراء حسّاس: عند الإكمال يُستثنى الموظف من المسيّرات ويُحسب رصيده النهائي. تبقى سجلّاته للأرشيف.</span>
          </div>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="t-emp">الموظف</Label>
              <AppSelect id="t-emp" className="h-9" value={tEmp} onValueChange={(next) => setTEmp(next)} disabled={editingTermId != null}>
                <option value="">— اختر موظفاً —</option>
                {activeEmps.map((e) => <option key={e.id} value={String(e.id)}>{e.fullName}{e.position ? ` — ${e.position}` : ""}</option>)}
              </AppSelect>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="t-type">نوع الإنهاء</Label>
                <AppSelect id="t-type" className="h-9" value={tType} onValueChange={(next) => setTType(next)}>
                  {TERMINATION_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </AppSelect>
              </div>
              <div className="space-y-1"><Label htmlFor="t-lastday">آخر يوم عمل</Label><Input id="t-lastday" type="date" dir="ltr" value={tLastDay} onChange={(e) => setTLastDay(e.target.value)} /></div>
            </div>
            {selectedTermEmp && (selectedTermEmp.userId != null || selectedTermEmp.deviceLinked) && (
              <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs space-y-1" data-testid="termination-preflight">
                <div className="font-medium text-[var(--sem-warn)]">سيُنفَّذ تلقائياً عند إكمال الإجراء (لا عند تسجيله):</div>
                <ul className="list-disc ps-4 space-y-0.5 text-muted-foreground">
                  {selectedTermEmp.userId != null && <li>تعطيل حساب دخوله للنظام وإنهاء جلساته المفتوحة فوراً.</li>}
                  {selectedTermEmp.deviceLinked && (
                    <li>حدُّ ربطه بجهاز الحضور بيوم العمل الأخير ({tLastDay}) — بصماتُ ذلك اليوم تُنسَب إليه، وما بعده لا يُنسب. أيام حضوره المسجّلة تبقى.</li>
                  )}
                </ul>
              </div>
            )}
            <TerminationBreakdownFields
              idPrefix="t"
              open={termOpen}
              employeeId={tEmp ? Number(tEmp) : null}
              isOwner={isOwner}
              value={tBreakdown}
              onChange={setTBreakdown}
              excessDebtHandling={tExcessDebtHandling}
              onExcessDebtHandlingChange={setTExcessDebtHandling}
              excessDebtWaiverReason={tExcessDebtWaiverReason}
              onExcessDebtWaiverReasonChange={setTExcessDebtWaiverReason}
              earnedGrossFooter={
                <>
                  {expectedWage != null && (
                    <div className={`text-2xs rounded-md border p-2 leading-relaxed ${wageDiverged ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]" : "text-muted-foreground"}`}>
                      <span className="font-medium">سجلّ الحضور يقول {iqd(expectedWage)} د.ع</span>
                      {" "}حتى {tLastDay} (بتركيب بند المسيّر: أساس + مخصّصات + أوفر تايم).
                      {wageDiverged && (
                        <> الفارق <b dir="ltr">{iqd(wageGap!.toFixed(2))}</b> د.ع.
                          {wagePlannedAhead
                            ? " إنهاءٌ مخطَّط — بصماتُ الأيام الباقية لم تصل بعد، فالاشتقاق ناقصٌ ولا يُلزمك."
                            : wageEnforced
                              ? " صحّح الرقم أو اذكر سبب الاختلاف أدناه."
                              : " أساسُ أجر هذا الموظف ليس الحضور، فالمقارنة للاطّلاع."}
                        </>
                      )}
                    </div>
                  )}
                  {wageEnforced && (
                    <div className="space-y-1">
                      <Label htmlFor="t-wage-reason">سبب اختلاف الأجر عن سجلّ الحضور</Label>
                      <Input
                        id="t-wage-reason"
                        value={tWageReason}
                        onChange={(e) => setTWageReason(e.target.value)}
                        placeholder="مثال: بدل إجازةٍ غير مسجّل، أو تصحيحُ بصمةٍ لم يُطوَ بعد"
                      />
                    </div>
                  )}
                </>
              }
            />
            <div className="space-y-2 rounded-md border p-3">
              <div className="space-y-1">
                <Label htmlFor="t-evidence">مرجع المراجعة البشرية ومصدر القيم</Label>
                <Textarea id="t-evidence" rows={2} value={tEvidenceNote} onChange={(event) => setTEvidenceNote(event.target.value)} placeholder="مثال: كشف المحاسب رقم… ومراجعة الموارد البشرية بتاريخ…" />
              </div>
              <label className="flex items-start gap-2 text-xs leading-5">
                <Checkbox checked={tZeroAmountsAttested} onCheckedChange={(checked) => setTZeroAmountsAttested(checked === true)} />
                <span>أقرّ بأن جميع القيم، بما فيها الأصفار، أُدخلت عمداً بعد مراجعة بشرية ولا تمثل احتساباً قانونياً تلقائياً.</span>
              </label>
            </div>
            {tPositiveSettlement && (
              <div className="rounded-md border p-3">
                <EmployeePaymentRailFields
                  idPrefix="t-payout"
                  direction="OUT"
                  branchId={selectedTermEmp?.branchId ?? null}
                  amount={tSettlement}
                  isOwner={isOwner}
                  value={tPaymentRail}
                  onChange={setTPaymentRail}
                  disabled={createTerm.isPending}
                />
              </div>
            )}
            <div className="space-y-1"><Label htmlFor="t-reason">السبب / ملاحظات</Label><Textarea id="t-reason" rows={2} value={tReason} onChange={(e) => setTReason(e.target.value)} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTermOpen(false)}>إلغاء</Button>
            <Button variant="destructive" disabled={createTerm.isPending || updateTerm.isPending} onClick={submitTerm}>{createTerm.isPending || updateTerm.isPending ? "جارٍ…" : editingTermId != null ? "حفظ التعديلات" : "حفظ إجراء الإنهاء"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TerminationReversalDialog
        target={reverseTarget}
        isOwner={isOwner}
        isPending={reversePayment.isPending || reverseRecognition.isPending || reissuePayment.isPending}
        onClose={() => setReverseTarget(null)}
        onSubmitPaymentReturn={(payload) => reversePayment.mutate(payload)}
        onSubmitRecognitionReversal={(payload) => reverseRecognition.mutate(payload)}
        onSubmitReissue={(payload) => reissuePayment.mutate(payload)}
      />
    </div>
  );
}
