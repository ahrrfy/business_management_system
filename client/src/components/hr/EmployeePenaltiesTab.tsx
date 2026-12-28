import { useState } from "react";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { newClientRequestId } from "@/lib/countQueue";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { confirm } from "@/lib/confirm";
import { fmtDate, toDate, type DateInput } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { payrollStatusLabel } from "@/lib/payrollAccrual";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { PENALTY_TYPE_LABELS } from "@shared/hr";
import { AlertTriangle, CheckCircle, Plus, Printer, Receipt, ShieldOff, XCircle } from "lucide-react";
import {
  printHrDecisionNotice,
  printHrDecisionThermal,
  type HrDecisionNoticePrintInput,
} from "@/lib/printing/printHrDecisionAndPayrollSheet";
import {
  PenaltyCancelDialog,
  PenaltyHistoricalAttestationDialog,
  PenaltyResolveHistoricalDialog,
} from "./PenaltyHistoricalAndCancelDialogs";
import { PenaltyIssueDialog } from "./PenaltyIssueDialog";
import { PenaltyWaiveDialog, type PenaltyWaiveTarget } from "./PenaltyWaiveDialog";

type PayrollAllocation = {
  runId: number;
  period: string;
  runStatus: string;
  amount: string;
};
type HistoricalAttestation = {
  status: "NEEDS_RECONCILIATION" | "RESOLVED";
  period: string;
  resolution?: "MARK_APPLIED_HISTORICAL" | "CANCEL_DRAFT";
  note?: string | null;
};

const payrollAllocations = (row: unknown): PayrollAllocation[] | null | undefined =>
  (row as { payrollAllocations?: PayrollAllocation[] | null }).payrollAllocations;
const historicalAttestation = (row: unknown): HistoricalAttestation | null | undefined =>
  (row as { historicalAttestation?: HistoricalAttestation | null }).historicalAttestation;
const remainingAmountOf = (row: unknown): string =>
  String((row as { remainingAmount?: string }).remainingAmount ?? "0.00");

function renderStatusBadge(
  status: string,
  payrollRunId: number | null,
  hist?: HistoricalAttestation | null,
) {
  const map: Record<string, { cls: string; label: string }> = {
    DRAFT: { cls: "badge-status-pending", label: "مسودة" },
    APPROVED: { cls: "bg-primary/10 text-primary", label: "معتمدة" },
    APPLIED: {
      cls: "badge-status-active",
      label:
        payrollRunId == null
          ? hist?.status === "RESOLVED"
            ? "مطابقة تاريخية محسومة"
            : "ارتباط المسير غير موثّق"
          : "مرتبطة بمسير — راجع حالته",
    },
    CANCELLED: { cls: "badge-status-cancelled", label: "ملغاة" },
  };
  const cfg = map[status];
  if (!cfg) return <span>{status}</span>;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${cfg.cls}`}>
      {cfg.label}
    </span>
  );
}

const toYearMonth = (v: DateInput): string | null => {
  const d = toDate(v);
  return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : null;
};

export function EmployeePenaltiesTab({
  employeeId,
  employeeName,
  branchName,
  jobTitle,
  currentUserId,
}: {
  employeeId: number;
  employeeName?: string | null;
  branchName?: string | null;
  jobTitle?: string | null;
  branchId?: number;
  currentUserId?: number;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const isOwner = trpc.auth.me.useQuery().data?.isOwner === true;
  const canViewPenalties = can("hrEnterprise.penalties.list");
  const q = trpc.hrEnterprise.penalties.list.useQuery({ employeeId }, { enabled: canViewPenalties });

  const [issueOpen, setIssueOpen] = useState(false);
  const [waiveTarget, setWaiveTarget] = useState<PenaltyWaiveTarget | null>(null);
  const [cancelTarget, setCancelTarget] = useState<{
    id: number;
    decisionNumber: string;
  } | null>(null);
  const [historicalTarget, setHistoricalTarget] = useState<{
    id: number;
    decisionNumber: string;
    requestKey: string;
  } | null>(null);
  const [resolveTarget, setResolveTarget] = useState<{
    id: number;
    decisionNumber: string;
    period: string;
    deductionAmount: string;
  } | null>(null);

  const approveMut = trpc.hrEnterprise.penalties.approve.useMutation({
    onSuccess: async () => {
      notify.ok("تم اعتماد القرار الانضباطي");
      await Promise.all([
        utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
        utils.payroll.list.invalidate(),
        utils.decisions?.inbox?.invalidate?.(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <div>
          <CardTitle className="text-base flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden />
            العقوبات والقرارات الانضباطية
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            سجل القرارات الانضباطية وربط استقطاعاتها بمسير الرواتب.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => setIssueOpen(true)}
          className="gap-1.5"
          disabled={!can("hrEnterprise.penalties.create")}
        >
          <Plus className="h-4 w-4" aria-hidden />
          إصدار عقوبة انضباطية
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {!canViewPenalties ? (
          <div className="p-6 text-center text-sm text-muted-foreground">
            لا تملك صلاحية عرض القرارات الانضباطية.
          </div>
        ) : q.isLoading ? (
          <div className="p-6 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
        ) : q.isError || !q.data ? (
          <div className="p-6 text-center text-sm text-destructive" role="alert">
            تعذّر تحميل القرارات الانضباطية. أعد المحاولة.
          </div>
        ) : q.data.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            سجل الموظف نظيف، لا توجد عقوبات أو إنذارات مسجلة.
          </div>
        ) : (
          <ScrollTableShell bordered={false}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>نوع العقوبة</TableHead>
                  <TableHead>رقم القرار</TableHead>
                  <TableHead>تاريخ القرار</TableHead>
                  <TableHead>أيام الاستقطاع</TableHead>
                  <TableHead>المبلغ المحدد بالقرار</TableHead>
                  <TableHead>المبلغ المثبّت في المسير</TableHead>
                  <TableHead>السبب</TableHead>
                  <TableHead>الحالة</TableHead>
                  <TableHead className="w-44 sticky end-0 z-30 bg-muted border-s border-border/70 text-center">إجراء</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.data.map((p) => {
                  const rem = remainingAmountOf(p);
                  const allocs = payrollAllocations(p);
                  const hist = historicalAttestation(p);
                  const hasAlloc = Boolean(allocs?.length);
                  const canCancelRow =
                    (p.status === "DRAFT" && !hist) ||
                    (p.status === "APPROVED" && p.payrollRunId == null && !hasAlloc);
                  const canWaiveRow =
                    isOwner &&
                    can("hrEnterprise.penalties.waiveRemaining") &&
                    p.status === "APPROVED" &&
                    p.penaltyType === "SALARY_DEDUCTION" &&
                    D(rem).gt(0);
                  return (
                    <TableRow key={p.id}>
                      <TableCell className="font-medium text-xs">
                        {PENALTY_TYPE_LABELS[p.penaltyType] ?? p.penaltyType}
                      </TableCell>
                      <TableCell dir="ltr" className="text-start font-mono text-xs">
                        {p.decisionNumber}
                      </TableCell>
                      <TableCell dir="ltr" className="text-start text-xs">
                        {fmtDate(p.decisionDate)}
                      </TableCell>
                      <TableCell className="tabular-nums text-xs">
                        {p.penaltyType === "SUSPENSION" && p.suspensionFrom && p.suspensionTo ? (
                          <div>
                            <span dir="ltr">
                              {fmtDate(p.suspensionFrom)} .. {fmtDate(p.suspensionTo)}
                            </span>
                            <span className="block text-muted-foreground">{p.deductionDays} يوم عمل</span>
                          </div>
                        ) : D(p.deductionDays).gt(0) ? (
                          `${p.deductionDays} يوم`
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell dir="ltr" className="text-start text-xs tabular-nums">
                        {p.penaltyType === "SALARY_DEDUCTION" ? (
                          <div>
                            <div>{iqd(p.deductionAmount)}</div>
                            {D(p.waivedAmount ?? 0).gt(0) && (
                              <span className="block text-muted-foreground">معفى: {iqd(p.waivedAmount)}</span>
                            )}
                            {D(rem).gt(0) && <span className="block text-primary">متبقٍّ: {iqd(rem)}</span>}
                          </div>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums max-w-[240px] whitespace-normal">
                        {allocs?.length
                          ? allocs.map((a) => (
                              <div key={`${a.runId}-${a.period}`}>
                                <span dir="ltr">{iqd(a.amount)}</span>
                                <span className="block text-muted-foreground">
                                  مسير {a.period} #{a.runId} — {payrollStatusLabel(a.runStatus)}
                                </span>
                              </div>
                            ))
                          : p.penaltyType === "SUSPENSION"
                            ? "يُحسم ضمن تخفيض الأجر (المستوى 0)"
                            : "لا يوجد تخصيص موثّق"}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[200px] truncate">
                        {p.reason}
                      </TableCell>
                      <TableCell className="max-w-[240px] whitespace-normal">
                        {renderStatusBadge(p.status, p.payrollRunId, hist)}
                        {p.payrollRunId != null && (
                          <span className="block text-xs text-muted-foreground">مسير #{p.payrollRunId}</span>
                        )}
                        {hist?.status === "NEEDS_RECONCILIATION" && (
                          <span className="block mt-1 text-xs text-muted-foreground">
                            إقرار بحسم يدوي لشهر {hist.period} يحتاج مطابقة السند والخزينة؛ لم يُسجّل خصماً في
                            المسير.
                          </span>
                        )}
                        {hist?.status === "RESOLVED" && (
                          <span className="block mt-1 text-xs text-muted-foreground">
                            تم حسم المطابقة التاريخية لشهر {hist.period}
                            {hist.note ? ` — ${hist.note}` : ""}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="sticky end-0 z-10 bg-card border-s border-border/70">
                        {p.status === "DRAFT" && hist?.status === "NEEDS_RECONCILIATION" && (
                          isOwner ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() =>
                                setResolveTarget({
                                  id: p.id,
                                  decisionNumber: p.decisionNumber,
                                  period: hist.period,
                                  deductionAmount: String(p.deductionAmount ?? "0.00"),
                                })
                              }
                            >
                              حسم المطابقة التاريخية
                            </Button>
                          ) : (
                            <span className="text-xs text-muted-foreground">لا تتاح الإجراءات قبل المطابقة</span>
                          )
                        )}
                        {(canCancelRow || canWaiveRow || p.status === "APPROVED" || p.status === "APPLIED") && (
                          <div className="flex flex-wrap items-center gap-1">
                            {(p.status === "APPROVED" || p.status === "APPLIED") && (() => {
                              const decisionPrintInput: HrDecisionNoticePrintInput = {
                                kind: p.penaltyType === "SUSPENSION" ? "SUSPENSION" : "PENALTY",
                                decisionId: p.id,
                                decisionNumber: p.decisionNumber,
                                decisionDate: fmtDate(p.decisionDate),
                                employeeName:
                                  employeeName ||
                                  (p as { employeeName?: string }).employeeName ||
                                  `موظف #${employeeId}`,
                                employeeId,
                                branchName: branchName ?? null,
                                jobTitle: jobTitle ?? null,
                                penaltyTypeLabel:
                                  PENALTY_TYPE_LABELS[p.penaltyType as keyof typeof PENALTY_TYPE_LABELS] ?? p.penaltyType,
                                amount: String(p.deductionAmount ?? "0.00"),
                                days: p.deductionDays,
                                suspensionFrom: (p as { suspensionFrom?: string | null }).suspensionFrom ?? null,
                                suspensionTo: (p as { suspensionTo?: string | null }).suspensionTo ?? null,
                                payrollPeriod: toYearMonth(p.decisionDate),
                                reason: p.reason,
                              };
                              return (
                                <>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-7 px-2 text-xs gap-1"
                                    aria-label="طباعة إشعار القرار حراري 80مم"
                                    title="طباعة إشعار القرار حراري 80مم"
                                    onClick={() => void printHrDecisionThermal(decisionPrintInput)}
                                  >
                                    <Receipt className="h-3 w-3" aria-hidden />
                                    80مم
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    aria-label="طباعة إشعار القرار"
                                    title="طباعة إشعار القرار"
                                    onClick={() => printHrDecisionNotice(decisionPrintInput)}
                                  >
                                    <Printer className="h-3.5 w-3.5" aria-hidden />
                                  </Button>
                                </>
                              );
                            })()}
                            {p.status === "DRAFT" && !hist && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-primary hover:bg-primary/10 gap-1"
                                disabled={
                                  !can("hrEnterprise.penalties.approve") ||
                                  approveMut.isPending ||
                                  (p.createdById === currentUserId && !isOwner)
                                }
                                onClick={async () => {
                                  const ok = await confirm({
                                    variant: "warning",
                                    title: "اعتماد القرار الانضباطي",
                                    description: `اعتماد القرار رقم ${p.decisionNumber}؟`,
                                    confirmText: "اعتماد",
                                  });
                                  if (ok) approveMut.mutate({ id: p.id });
                                }}
                              >
                                <CheckCircle className="h-3 w-3" aria-hidden />
                                اعتماد
                              </Button>
                            )}
                            {p.status === "DRAFT" &&
                              isOwner &&
                              p.penaltyType === "SALARY_DEDUCTION" &&
                              D(p.deductionAmount).gt(0) &&
                              !hist && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  onClick={() =>
                                    setHistoricalTarget({
                                      id: p.id,
                                      decisionNumber: p.decisionNumber,
                                      requestKey:
                                        typeof globalThis.crypto?.randomUUID === "function"
                                          ? globalThis.crypto.randomUUID()
                                          : newClientRequestId(),
                                    })
                                  }
                                >
                                  إقرار حسم تاريخي
                                </Button>
                              )}
                            {canWaiveRow && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs gap-1"
                                onClick={() =>
                                  setWaiveTarget({
                                    id: p.id,
                                    decisionNumber: p.decisionNumber,
                                    remainingAmount: rem,
                                  })
                                }
                              >
                                <ShieldOff className="h-3 w-3" aria-hidden />
                                إعفاء المتبقي
                              </Button>
                            )}
                            {canCancelRow && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 gap-1"
                                disabled={!can("hrEnterprise.penalties.cancel")}
                                onClick={() =>
                                  setCancelTarget({
                                    id: p.id,
                                    decisionNumber: p.decisionNumber,
                                  })
                                }
                              >
                                <XCircle className="h-3 w-3" aria-hidden />
                                <span>إلغاء</span>
                              </Button>
                            )}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </ScrollTableShell>
        )}
      </CardContent>

      {issueOpen && (
        <PenaltyIssueDialog
          open={issueOpen}
          onOpenChange={setIssueOpen}
          employeeId={employeeId}
          canCreate={can("hrEnterprise.penalties.create")}
        />
      )}
      {waiveTarget != null && (
        <PenaltyWaiveDialog
          target={waiveTarget}
          onClose={() => setWaiveTarget(null)}
          employeeId={employeeId}
        />
      )}
      {historicalTarget != null && (
        <PenaltyHistoricalAttestationDialog
          target={historicalTarget}
          onClose={() => setHistoricalTarget(null)}
          employeeId={employeeId}
          isOwner={isOwner}
        />
      )}
      {cancelTarget != null && (
        <PenaltyCancelDialog
          target={cancelTarget}
          onClose={() => setCancelTarget(null)}
          employeeId={employeeId}
        />
      )}
      {resolveTarget != null && (
        <PenaltyResolveHistoricalDialog
          target={resolveTarget}
          onClose={() => setResolveTarget(null)}
          employeeId={employeeId}
        />
      )}
    </Card>
  );
}
