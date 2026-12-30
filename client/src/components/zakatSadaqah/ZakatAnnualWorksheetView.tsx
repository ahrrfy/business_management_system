import { useCallback, useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import {
  BellRing,
  CalendarClock,
  CheckCircle2,
  Eye,
  Printer,
  RefreshCw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { DataTable } from "@/components/data-table/DataTable";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { VoidZakatAssessmentButton } from "./ZakatOwnerReversalButtons";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  computeZakatAssessment,
  type ZakatWorksheetLine,
} from "@shared/zakatCalculator";
import {
  computeAnnualZakatCycleStatus,
  formatSadaqahMonthAr,
  ZAKAT_CALENDAR_TERMS,
  ZAKAT_CYCLE_STATE_TERMS,
  ZAKAT_DEFAULT_CALENDAR_TYPE,
  ZAKAT_EQUITY_SOURCE_TERMS,
  ZAKAT_VALUATION_TERMS,
  zakatAssessmentStatusCompact,
  zakatCalendarCompact,
  zakatCycleStateCompact,
  zakatEquitySourceCompact,
  zakatValuationCompact,
  type ZakatCalendarType,
  type ZakatCycleState,
  type ZakatEquitySourceRole,
  type ZakatInventoryValuationMode,
} from "@shared/zakatSadaqahTerms";

function cycleStateBadgeVariant(
  state: ZakatCycleState,
): "success" | "warning" | "danger" | "info" | "secondary" {
  switch (state) {
    case "SETTLED_FOR_YEAR":
      return "success";
    case "DUE_NOW":
      return "warning";
    case "OVERDUE":
      return "danger";
    case "REMINDER_SOON":
      return "info";
    default:
      return "secondary";
  }
}
import type { DisburseTarget } from "./DisburseCharityDialog";

type AssessmentRow = RouterOutputs["zakatSadaqah"]["listZakatAssessments"][number];

interface ZakatAnnualWorksheetViewProps {
  canSaveDraft: boolean;
  canApprove: boolean;
  canDisburse: boolean;
  onRequestDisburse: (target: DisburseTarget) => void;
}

export function ZakatAnnualWorksheetView({
  canSaveDraft,
  canApprove,
  canDisburse,
  onRequestDisburse,
}: ZakatAnnualWorksheetViewProps) {
  const utils = trpc.useUtils();
  const meQ = trpc.auth.me.useQuery();
  const isOwner = Boolean(meQ.data?.isOwner);
  const todayStr = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const [draftId, setDraftId] = useState<number | null>(null);
  const [viewingCertId, setViewingCertId] = useState<number | null>(null);
  const [useLiveSnapshot, setUseLiveSnapshot] = useState(false);
  const [label, setLabel] = useState(
    `شهادة الزكاة السنوية (شهر 10 الميلادي) — ${todayStr.slice(0, 4)}`,
  );
  const [asOfDate, setAsOfDate] = useState(todayStr);
  const [calendarType, setCalendarType] = useState<ZakatCalendarType>(
    ZAKAT_DEFAULT_CALENDAR_TYPE,
  );
  const [inventoryValuationMode, setInventoryValuationMode] =
    useState<ZakatInventoryValuationMode>("SELLING_PRICE");
  const [equitySourceRole, setEquitySourceRole] =
    useState<ZakatEquitySourceRole>("RETAINED_EARNINGS");
  const [goldPrice24kIqd, setGoldPrice24kIqd] = useState("135000");
  const [manualInvAdj, setManualInvAdj] = useState("0");
  const [doubtfulAr, setDoubtfulAr] = useState("0");

  const validGold =
    /^\d+(\.\d{1,2})?$/.test(goldPrice24kIqd) &&
    /[1-9]/.test(goldPrice24kIqd) &&
    /^-?\d+(\.\d{1,2})?$/.test(manualInvAdj || "0") &&
    /^\d+(\.\d{1,2})?$/.test(doubtfulAr || "0");

  const assessmentsQuery = trpc.zakatSadaqah.listZakatAssessments.useQuery();
  const annualCycle = useMemo(
    () =>
      computeAnnualZakatCycleStatus({
        todayDateStr: todayStr,
        assessments: assessmentsQuery.data ?? [],
      }),
    [todayStr, assessmentsQuery.data],
  );
  const viewingCert = useMemo(
    () =>
      viewingCertId != null
        ? ((assessmentsQuery.data ?? []).find((c) => c.id === viewingCertId) ??
          null)
        : null,
    [assessmentsQuery.data, viewingCertId],
  );

  // استعلام اللقطة المحاسبية يرتبط حصراً بمعرف المسودة وتاريخ الحول — وتُحسب الخيارات وسعر الذهب محلياً في 0ms!
  const previewQuery = trpc.zakatSadaqah.zakatPreview.useQuery(
    {
      draftId: useLiveSnapshot ? null : draftId,
      asOfDate,
      calendarType: ZAKAT_DEFAULT_CALENDAR_TYPE,
      goldPrice24kIqd: "135000",
      inventoryValuationMode: "SELLING_PRICE",
      manualInventoryAdjustmentIqd: "0",
      doubtfulReceivablesDeductionIqd: "0",
      equitySourceRole: "RETAINED_EARNINGS",
    },
    {
      enabled: viewingCert == null,
      staleTime: 60_000,
      placeholderData: (prev) => prev,
    },
  );

  const saveDraftMutation = trpc.zakatSadaqah.saveZakatDraft.useMutation({
    onSuccess: async (res) => {
      setViewingCertId(null);
      setDraftId(res.id);
      setUseLiveSnapshot(false);
      notify.ok(
        ACTION_LABELS.saved,
        `حُفظت مسودة الشهادة (${res.assessmentNumber}) — يمكنك تبديل تقييم المخزون قبل الاعتماد النهائي.`,
      );
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listZakatAssessments.invalidate(),
        utils.zakatSadaqah.zakatPreview.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const approveMutation = trpc.zakatSadaqah.approveAssessment.useMutation({
    onSuccess: async (res) => {
      setDraftId(null);
      setUseLiveSnapshot(false);
      setViewingCertId(res.id);
      notify.ok(
        ACTION_LABELS.approved,
        `اعتُمدت الشهادة (${res.assessmentNumber}) وخُصمت الفريضة تلقائياً من حقوق الملكية.`,
      );
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listZakatAssessments.invalidate(),
        utils.zakatSadaqah.zakatPreview.invalidate(),
        utils.reports.financialPosition.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const deleteDraftMutation = trpc.zakatSadaqah.deleteZakatDraft.useMutation({
    onSuccess: async () => {
      setDraftId(null);
      setViewingCertId(null);
      notify.ok("تم حذف مسودة شهادة الزكاة غير المعتمدة.");
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.listZakatAssessments.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const snap = viewingCert
    ? viewingCert.snapshotJson
    : previewQuery.data?.snapshot;

  const calc = useMemo(() => {
    if (viewingCert) return viewingCert.calculationJson;
    if (!snap || !validGold) return previewQuery.data?.calculation;
    return computeZakatAssessment(snap, {
      calendarType,
      goldPrice24kIqd,
      inventoryValuationMode,
      manualInventoryAdjustmentIqd: manualInvAdj || "0",
      doubtfulReceivablesDeductionIqd: doubtfulAr || "0",
      equitySourceRole,
    });
  }, [
    viewingCert,
    snap,
    validGold,
    previewQuery.data?.calculation,
    calendarType,
    goldPrice24kIqd,
    inventoryValuationMode,
    manualInvAdj,
    doubtfulAr,
    equitySourceRole,
  ]);

  const printZakatCalculation = useCallback(
    (
      docTitle: string,
      targetCalc: AssessmentRow["calculationJson"] | undefined,
    ) => {
      if (!targetCalc) return;
      const rows = [
        ...targetCalc.assetLines.map((l) => ({
          section: "موجودات زكوية (+)",
          code: l.iraqiAccountCode,
          label: l.label,
          amount: fmtAr(l.amount),
        })),
        ...targetCalc.liabilityLines.map((l) => ({
          section: "حسميات حالة (-)",
          code: l.iraqiAccountCode,
          label: l.label,
          amount: fmtAr(l.amount),
        })),
        ...targetCalc.exemptLines.map((l) => ({
          section: "معفيات شرعية (0)",
          code: l.iraqiAccountCode,
          label: l.label,
          amount: fmtAr(l.amount),
        })),
      ];
      printReportDoc({
        title: docTitle,
        headerExtra: [
          { label: "تاريخ الحول", value: targetCalc.asOfDate },
          {
            label: "التقويم والنسبة",
            value: zakatCalendarCompact(targetCalc.calendarType),
          },
          {
            label: "تقويم المخزون",
            value: zakatValuationCompact(targetCalc.inventoryValuationMode),
          },
          {
            label: "النصاب الشرعي (85غ ذهب)",
            value: fmtAr(targetCalc.nisabAmountIqd),
          },
        ],
        note: `تُقتطع فريضة الزكاة تلقائياً من حقوق الملكية (${zakatEquitySourceCompact(targetCalc.equitySourceRole)}) التزاماً بالمعيار الشرعي (35) ولا تُحمّل كمصروف تشغيلي.`,
        columns: [
          { key: "section", label: "التصنيف" },
          { key: "code", label: "الدليل العراقي" },
          { key: "label", label: "البند" },
          { key: "amount", label: "المبلغ", align: "left" },
        ],
        rows,
        showIndex: false,
        summary: [
          {
            label: "إجمالي الموجودات الزكوية",
            value: fmtAr(targetCalc.totalZakatableAssets),
          },
          {
            label: "إجمالي الالتزامات المحسومة",
            value: fmtAr(targetCalc.totalDeductibleLiabilities),
          },
          {
            label: "صافي الوعاء الزكوي",
            value: fmtAr(targetCalc.netZakatableBase),
          },
          {
            label: "مقدار الزكاة الواجبة",
            value: fmtAr(targetCalc.zakatDueAmount),
            large: true,
            bold: true,
          },
        ],
      });
    },
    [],
  );

  const lineColumns = useMemo<ColumnDef<ZakatWorksheetLine>[]>(
    () => [
      {
        accessorKey: "iraqiAccountCode",
        header: "الرمز",
        cell: ({ row }) => (
          <Badge variant="outline" className="text-2xs px-1.5">
            {row.original.iraqiAccountCode}
          </Badge>
        ),
      },
      {
        accessorKey: "label",
        header: "البند الزكوي",
        meta: { wrap: true },
        cell: ({ row }) => (
          <div className="space-y-0.5 py-0.5 max-w-xl whitespace-normal">
            <div className="font-semibold text-xs sm:text-sm leading-snug">
              {row.original.label}
            </div>
            <div className="text-2xs text-muted-foreground leading-snug">
              {row.original.note}
            </div>
          </div>
        ),
      },
      {
        accessorKey: "amount",
        header: "القيمة (د.ع)",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="font-bold tabular-nums">
            {fmtAr(row.original.amount)}
          </span>
        ),
      },
    ],
    [],
  );

  const renderCertificateActions = useCallback(
    (c: AssessmentRow) => {
      const isEditable = c.status === "DRAFT" || c.status === "PENDING_APPROVAL";
      const showEdit = canSaveDraft && isEditable;
      const showReadOnlyView = !showEdit;
      const showApprove = canApprove && isEditable;
      const showPay =
        canDisburse && D(c.remainingUnpaid).gt(0) && c.status !== "DRAFT";
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          {showReadOnlyView && (
            <Button
              size="sm"
              variant={viewingCertId === c.id ? "secondary" : "ghost"}
              onClick={() => {
                setDraftId(null);
                setUseLiveSnapshot(false);
                setViewingCertId(c.id);
              }}
            >
              <Eye className="size-3.5 me-1" />
              معاينة
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => printZakatCalculation(c.label, c.calculationJson)}
          >
            <Printer className="size-3.5 me-1" />
            {ACTION_LABELS.print}
          </Button>
          {showEdit && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setViewingCertId(null);
                setDraftId(c.id);
                setUseLiveSnapshot(false);
                setLabel(c.label);
                setAsOfDate(c.asOfDate);
                setCalendarType(c.calendarType);
                setInventoryValuationMode(c.inventoryValuationMode);
                setEquitySourceRole(c.equitySourceRole);
                setGoldPrice24kIqd(c.goldPrice24kIqd);
                setManualInvAdj(c.manualInventoryAdjustmentIqd);
                setDoubtfulAr(c.doubtfulReceivablesDeductionIqd);
              }}
            >
              {ACTION_LABELS.edit}
            </Button>
          )}
          {showApprove && (
            <Button
              size="sm"
              variant="outline"
              disabled={approveMutation.isPending}
              onClick={async () => {
                const ok = await confirm({
                  variant: "warning",
                  title: `اعتماد الشهادة ${c.assessmentNumber} وخصمها من حقوق الملكية؟`,
                  description: `سيُخصم مبلغ (${fmtAr(c.zakatDueAmount)}) تلقائياً من (${zakatEquitySourceCompact(c.equitySourceRole)}) إلى مخصص الزكاة المستحقة دون المساس بالمصروفات التشغيلية.`,
                  confirmText: ACTION_LABELS.approve,
                });
                if (ok) approveMutation.mutate({ id: c.id });
              }}
            >
              <CheckCircle2 className="size-3.5 me-1" />
              {ACTION_LABELS.approve}
            </Button>
          )}
          {showPay && (
            <Button
              size="sm"
              onClick={() =>
                onRequestDisburse({
                  kind: "ZAKAT_ASSESSMENT",
                  assessmentId: c.id,
                  assessmentNumber: c.assessmentNumber,
                  suggestedAmount: c.remainingUnpaid,
                  title: `أداء دفعة زكاة — ${c.assessmentNumber}`,
                })
              }
            >
              صرف دفعة
            </Button>
          )}
          {c.status === "DRAFT" && isOwner && (
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              disabled={deleteDraftMutation.isPending}
              onClick={async () => {
                const ok = await confirm({
                  variant: "danger",
                  title: `حذف مسودة شهادة الزكاة ${c.assessmentNumber}؟`,
                  description: "سيتم حذف المسودة غير المعتمدة نهائياً دون أي أثر مالي.",
                  confirmText: "حذف المسودة",
                });
                if (ok) {
                  deleteDraftMutation.mutate({
                    assessmentId: c.id,
                    reason: `حذف مسودة الزكاة ${c.assessmentNumber} قبل الاعتماد`,
                  });
                }
              }}
            >
              حذف
            </Button>
          )}
          {c.status === "APPROVED" && Number(c.paidAmount ?? 0) <= 0 && isOwner && (
            <VoidZakatAssessmentButton
              assessmentId={c.id}
              assessmentNumber={c.assessmentNumber}
              onSuccess={() => {
                void utils.zakatSadaqah.listZakatAssessments.invalidate();
                void utils.zakatSadaqah.overview.invalidate();
              }}
            />
          )}
        </div>
      );
    },
    [
      approveMutation,
      deleteDraftMutation,
      canApprove,
      canDisburse,
      canSaveDraft,
      isOwner,
      onRequestDisburse,
      printZakatCalculation,
      utils,
      viewingCertId,
    ],
  );

  const certColumns = useMemo<ColumnDef<AssessmentRow>[]>(
    () => [
      {
        accessorKey: "assessmentNumber",
        header: "الشهادة",
        cell: ({ row }) => (
          <span className="font-bold tabular-nums">
            {row.original.assessmentNumber}
          </span>
        ),
      },
      {
        accessorKey: "asOfDate",
        header: "الحول",
        meta: { align: "center" },
        cell: ({ row }) => (
          <span className="tabular-nums">
            {fmtDate(new Date(`${row.original.asOfDate}T00:00:00Z`))}
          </span>
        ),
      },
      {
        accessorKey: "inventoryValuationMode",
        header: "تقييم المخزون",
        meta: { wrap: true },
        cell: ({ row }) => (
          <span className="text-xs block max-w-[130px] whitespace-normal">
            {zakatValuationCompact(row.original.inventoryValuationMode)}
          </span>
        ),
      },
      {
        accessorKey: "netZakatableBase",
        header: "صافي الوعاء",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">
            {fmtAr(row.original.netZakatableBase)}
          </span>
        ),
      },
      {
        accessorKey: "zakatDueAmount",
        header: "الزكاة الواجبة",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="font-bold tabular-nums">
            {fmtAr(row.original.zakatDueAmount)}
          </span>
        ),
      },
      {
        accessorKey: "remainingUnpaid",
        header: "المتبقي",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="tabular-nums">
            {fmtAr(row.original.remainingUnpaid)}
          </span>
        ),
      },
      {
        accessorKey: "status",
        header: "الحالة",
        meta: { align: "center" },
        cell: ({ row }) => {
          const isFullySettled = row.original.status === "PAID";
          const certBadgeVariant = isFullySettled ? "default" : "secondary";
          return (
            <Badge variant={certBadgeVariant}>
              {zakatAssessmentStatusCompact(row.original.status)}
            </Badge>
          );
        },
      },
      {
        id: "actions",
        header: "الإجراء",
        meta: { align: "center" },
        cell: ({ row }) => renderCertificateActions(row.original),
      },
    ],
    [renderCertificateActions],
  );

  const isReadOnlyCertView = viewingCert != null;
  const displayLabel = viewingCert ? viewingCert.label : label;
  const displayAsOfDate = viewingCert ? viewingCert.asOfDate : asOfDate;
  const displayCalendarType = viewingCert
    ? viewingCert.calendarType
    : calendarType;
  const displayValuationMode = viewingCert
    ? viewingCert.inventoryValuationMode
    : inventoryValuationMode;
  const displayEquitySourceRole = viewingCert
    ? viewingCert.equitySourceRole
    : equitySourceRole;
  const displayGoldPrice = viewingCert
    ? viewingCert.goldPrice24kIqd
    : goldPrice24kIqd;
  const displayManualInvAdj = viewingCert
    ? viewingCert.manualInventoryAdjustmentIqd
    : manualInvAdj;
  const displayDoubtfulAr = viewingCert
    ? viewingCert.doubtfulReceivablesDeductionIqd
    : doubtfulAr;

  function handlePrintWorksheet() {
    printZakatCalculation(displayLabel, calc);
  }

  const renderZakatLineMobileCard = (line: ZakatWorksheetLine) => (
    <div className="rounded-lg border bg-card p-3 space-y-1 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5">
          <Badge variant="outline" className="text-2xs px-1.5">
            {line.iraqiAccountCode}
          </Badge>
          <div className="font-bold text-sm leading-snug pt-0.5">
            {line.label}
          </div>
        </div>
        <span className="font-extrabold tabular-nums text-sm shrink-0">
          {fmtAr(line.amount)}
        </span>
      </div>
      <p className="text-muted-foreground leading-snug">{line.note}</p>
    </div>
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="flex items-start gap-2.5">
            <CalendarClock className="size-4 text-primary shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-bold">
                  الجدولة السنوية الثابتة (شهر 10 الميلادي)
                </span>
                <Badge
                  variant={cycleStateBadgeVariant(annualCycle.cycleState)}
                  title={ZAKAT_CYCLE_STATE_TERMS[annualCycle.cycleState].tooltip}
                >
                  {zakatCycleStateCompact(annualCycle.cycleState)}
                </Badge>
              </div>
              <div className="text-xs text-muted-foreground leading-relaxed">
                موعد الاحتساب والصرف السنوي المعتمد:{" "}
                <strong className="text-foreground">
                  {formatSadaqahMonthAr(annualCycle.nextDueMonth)}
                </strong>{" "}
                (حتى {annualCycle.nextDueEndDate})، ويتكرر كل شهر 10 من كل عام.
              </div>
            </div>
          </div>

          <div className="flex items-start gap-2.5">
            <ShieldCheck className="size-4 text-primary shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-sm font-bold">
                الامتثال الشرعي السني ومعيار أيوفي (35)
              </div>
              <div className="text-xs text-muted-foreground leading-relaxed">
                تطبق نسبة السنة الميلادية (2.5775%) افتراضيا جبرا لفارق أيام
                السنة الشمسية مع تقويم عروض التجارة بسعر البيع ومنع تكرار الزكاة
                في العام الواحد.
              </div>
            </div>
          </div>

          <div className="flex items-start gap-2.5">
            <BellRing className="size-4 text-primary shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-sm font-bold">
                التذكير السنوي الآلي للمالك والإدارة
              </div>
              <div className="text-xs text-muted-foreground leading-relaxed">
                يرسل النظام تذكيرا تحضيريا في أواخر شهر 9 ثم إشعار الاستحقاق عند
                دخول شهر 10 دون إجهاد للخادم، ويتوقف تلقائيا فور إتمام الصرف.
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-4">
          {viewingCert && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">
                  {viewingCert.assessmentNumber} ·{" "}
                  {zakatAssessmentStatusCompact(viewingCert.status)}
                </Badge>
                <span className="font-semibold">
                  معاينة الشهادة المحفوظة للقراءة والطباعة (الأرقام مجمدة وفق حساب الاعتماد)
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setViewingCertId(null)}
              >
                العودة لورقة العمل الحية
              </Button>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold">
                ورقة عمل احتساب الزكاة السنوية وشهادة الوعاء الزكوي
              </h2>
              <p className="text-xs text-muted-foreground">
                تقييم عروض التجارة المملوكة بسعر البيع السائد افتراضياً مع إتاحة
                التبديل الفوري إلى متوسط الكلفة المرجّح قبل الاعتماد.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!calc}
                onClick={handlePrintWorksheet}
              >
                <Printer className="size-3.5 me-1.5" />
                {ACTION_LABELS.print} A4
              </Button>
              {!isReadOnlyCertView &&
                canSaveDraft &&
                draftId != null &&
                asOfDate === todayStr && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setUseLiveSnapshot((prev) => !prev);
                      void utils.zakatSadaqah.zakatPreview.invalidate();
                    }}
                  >
                    <RefreshCw className="size-3.5 me-1.5" />
                    {useLiveSnapshot
                      ? "العودة للقطة المحفوظة"
                      : "تحديث الجرد الفوري"}
                  </Button>
                )}
              {!isReadOnlyCertView && canSaveDraft && (
                <SubmitButton
                  type="button"
                  size="sm"
                  pending={saveDraftMutation.isPending}
                  pendingText={ACTION_LABELS.saving}
                  disabled={!validGold}
                  onClick={() =>
                    saveDraftMutation.mutate({
                      id: draftId,
                      label,
                      asOfDate,
                      calendarType,
                      inventoryValuationMode,
                      equitySourceRole,
                      goldPrice24kIqd,
                      manualInventoryAdjustmentIqd: manualInvAdj || "0",
                      doubtfulReceivablesDeductionIqd: doubtfulAr || "0",
                      refreshSnapshot: draftId == null || useLiveSnapshot,
                    })
                  }
                >
                  <Save className="size-3.5 me-1.5" />
                  {draftId ? "تحديث المسودة" : "حفظ مسودة الشهادة"}
                </SubmitButton>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="zakat-gold">سعر غرام الذهب عيار 24 (د.ع)</Label>
              <MoneyInput
                id="zakat-gold"
                value={displayGoldPrice}
                onChange={setGoldPrice24kIqd}
                disabled={isReadOnlyCertView}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="zakat-date">تاريخ الجرد الفوري (يوم الحول)</Label>
              <Input
                id="zakat-date"
                type="date"
                value={displayAsOfDate}
                readOnly
                disabled
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="zakat-calendar">أساس الحول والنسبة</Label>
              <AppSelect
                id="zakat-calendar"
                value={displayCalendarType}
                disabled={isReadOnlyCertView}
                onValueChange={(v) => setCalendarType(v as ZakatCalendarType)}
              >
                <option value="GREGORIAN">
                  {ZAKAT_CALENDAR_TERMS.GREGORIAN.compact} (الافتراضي)
                </option>
                <option value="HIJRI">{ZAKAT_CALENDAR_TERMS.HIJRI.compact}</option>
              </AppSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="zakat-equity">بند حقوق الملكية المخصوم منه</Label>
              <AppSelect
                id="zakat-equity"
                value={displayEquitySourceRole}
                disabled={isReadOnlyCertView}
                onValueChange={(v) =>
                  setEquitySourceRole(v as ZakatEquitySourceRole)
                }
              >
                <option value="RETAINED_EARNINGS">
                  {ZAKAT_EQUITY_SOURCE_TERMS.RETAINED_EARNINGS.compact} (افتراضي)
                </option>
                <option value="OWNER_CURRENT">
                  {ZAKAT_EQUITY_SOURCE_TERMS.OWNER_CURRENT.compact}
                </option>
              </AppSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            {(["SELLING_PRICE", "WAVG_COST"] as const).map((valMode) => {
              const selected = displayValuationMode === valMode;
              const liveAmount =
                valMode === "SELLING_PRICE"
                  ? snap?.ownedInventoryAtSellingPrice
                  : snap?.ownedInventoryAtWavgCost;
              return (
                <button
                  key={valMode}
                  type="button"
                  aria-pressed={selected}
                  disabled={isReadOnlyCertView}
                  onClick={() => setInventoryValuationMode(valMode)}
                  className={`rounded-md border p-3 text-start transition-colors disabled:opacity-75 disabled:cursor-default ${
                    selected
                      ? "border-primary bg-primary/10"
                      : "hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm">
                      {ZAKAT_VALUATION_TERMS[valMode].compact}
                      {valMode === "SELLING_PRICE" ? " (الافتراضي)" : ""}
                    </span>
                    <span className="font-extrabold tabular-nums">
                      {liveAmount ? fmtAr(liveAmount) : "—"}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {ZAKAT_VALUATION_TERMS[valMode].tooltip}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="zakat-label">عنوان الشهادة</Label>
              <Input
                id="zakat-label"
                value={displayLabel}
                disabled={isReadOnlyCertView}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="zakat-inv-adj">
                تسوية تقويم مخزون يدوية (+/- د.ع)
              </Label>
              <MoneyInput
                id="zakat-inv-adj"
                value={displayManualInvAdj}
                onChange={setManualInvAdj}
                disabled={isReadOnlyCertView}
                allowNegative
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="zakat-doubtful">
                حسم ديون عملاء غير مرجوة التحصيل (د.ع)
              </Label>
              <MoneyInput
                id="zakat-doubtful"
                value={displayDoubtfulAr}
                onChange={setDoubtfulAr}
                disabled={isReadOnlyCertView}
              />
            </div>
          </div>

          {calc && (
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 rounded-md bg-muted/50 p-3.5">
              <div>
                <div className="text-xs text-muted-foreground">
                  النصاب الشرعي (85 غرام ذهب)
                </div>
                <div className="font-bold tabular-nums mt-0.5">
                  {fmtAr(calc.nisabAmountIqd)}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">
                  إجمالي الموجودات الزكوية
                </div>
                <div className="font-bold tabular-nums mt-0.5">
                  {fmtAr(calc.totalZakatableAssets)}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">
                  صافي الوعاء الزكوي الخاضع
                </div>
                <div className="font-bold tabular-nums mt-0.5">
                  {fmtAr(calc.netZakatableBase)}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <span>فريضة الزكاة الواجبة</span>
                  <Badge variant={calc.isAboveNisab ? "default" : "secondary"}>
                    {calc.isAboveNisab ? "بلغ النصاب" : "دون النصاب"}
                  </Badge>
                </div>
                <div className="text-lg font-extrabold tabular-nums text-primary mt-0.5">
                  {fmtAr(calc.zakatDueAmount)}
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {calc && (
        <div className="grid grid-cols-1 2xl:grid-cols-2 gap-4">
          <Card>
            <CardContent className="p-4 space-y-2">
              <h3 className="text-sm font-bold">
                (+) الموجودات الزكوية ({fmtAr(calc.totalZakatableAssets)})
              </h3>
              <DataTable
                columns={lineColumns}
                data={calc.assetLines}
                emptyText="لا توجد موجودات زكوية."
                searchable={false}
                bounded={false}
                embedded
                mobileCardRenderer={renderZakatLineMobileCard}
              />
            </CardContent>
          </Card>

          <div className="space-y-4">
            <Card>
              <CardContent className="p-4 space-y-2">
                <h3 className="text-sm font-bold">
                  (-) الالتزامات الحالة المحسومة (
                  {fmtAr(calc.totalDeductibleLiabilities)})
                </h3>
                <DataTable
                  columns={lineColumns}
                  data={calc.liabilityLines}
                  emptyText="لا توجد التزامات حالة."
                  searchable={false}
                  bounded={false}
                  embedded
                  mobileCardRenderer={renderZakatLineMobileCard}
                />
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4 space-y-2">
                <h3 className="text-sm font-bold">
                  (0) البنود المعفاة شرعاً والمستبعدة آلياً (للإفصاح)
                </h3>
                <DataTable
                  columns={lineColumns}
                  data={calc.exemptLines}
                  emptyText="لا توجد بنود مستبعدة."
                  searchable={false}
                  bounded={false}
                  embedded
                  mobileCardRenderer={renderZakatLineMobileCard}
                />
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      <Card>
        <CardContent className="p-4 space-y-2">
          <h3 className="text-sm font-bold">سجل شهادات الزكاة السنوية</h3>
          <DataTable
            columns={certColumns}
            data={assessmentsQuery.data ?? []}
            loading={assessmentsQuery.isLoading}
            searchable={false}
            bounded={false}
            emptyText="لا توجد شهادات زكاة محفوظة بعد؛ راجع ورقة العمل أعلاه واضغط «حفظ مسودة الشهادة»."
            mobileCardRenderer={(c) => {
              const isSettled = c.status === "PAID";
              const cardBadgeVariant = isSettled ? "default" : "secondary";
              const actions = renderCertificateActions(c);
              return (
                <div className="rounded-lg border bg-card p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm tabular-nums">
                      {c.assessmentNumber}
                    </span>
                    <Badge variant={cardBadgeVariant}>
                      {zakatAssessmentStatusCompact(c.status)}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t">
                    <div>
                      <span className="text-muted-foreground">الحول: </span>
                      <strong className="tabular-nums">
                        {fmtDate(new Date(`${c.asOfDate}T00:00:00Z`))}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">الزكاة الواجبة: </span>
                      <strong className="tabular-nums text-primary">
                        {fmtAr(c.zakatDueAmount)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">المتبقي: </span>
                      <strong className="tabular-nums">
                        {fmtAr(c.remainingUnpaid)}
                      </strong>
                    </div>
                  </div>
                  {actions && <div className="pt-2 border-t">{actions}</div>}
                </div>
              );
            }}
          />
        </CardContent>
      </Card>
    </div>
  );
}
