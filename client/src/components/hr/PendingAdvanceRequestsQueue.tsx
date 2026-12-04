import { useMemo, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CASH_BUCKET_LABELS, loanRequestStatusLabel } from "@shared/hr";
import { paymentMethodProse } from "@shared/terms";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentMethod,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { printVoucherWithAudit } from "@/components/vouchers/voucherExport";
import { usePrintAudit } from "@/hooks/usePrintAudit";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { currentBaghdadMonth } from "@/lib/businessMonth";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { CheckCircle2, Clock, X } from "lucide-react";

type QueueAdvanceRow = RouterOutputs["payroll"]["advancesList"][number];

function buildInitialRailForTarget(
  row: QueueAdvanceRow,
  isOwner: boolean,
): EmployeePaymentRailValue {
  const base = createInitialEmployeePaymentRailValue(isOwner);
  if (!isOwner) return { ...base, paymentMethod: "CASH", cashBucket: "DRAWER" };
  const method = (row.requestedPaymentMethod ?? row.preferredPayoutMethod ?? "CASH") as EmployeePaymentMethod;
  if (method === "CASH") {
    return {
      paymentMethod: "CASH",
      cashBucket: row.requestedCashBucket ?? "TREASURY",
      shiftId: row.requestedCashBucket === "DRAWER" ? (row.requestedShiftId ?? null) : null,
      referenceNumber: "",
      cardLastFour: "",
    };
  }
  return {
    paymentMethod: method,
    cashBucket: null,
    shiftId: null,
    referenceNumber: row.requestedReferenceNumber ?? "",
    cardLastFour: method === "CARD" ? (row.requestedCardLastFour ?? "") : "",
  };
}

export interface PendingAdvanceRequestsQueueProps {
  branchId: number | undefined;
  isOwner: boolean;
  currentUserId: number | null;
  currentUserName: string | null;
  branchMap: Map<number, string>;
  canApproveAndDisburse: boolean;
  canReview: boolean;
  onChanged: () => Promise<void> | void;
}

export function PendingAdvanceRequestsQueue({
  branchId,
  isOwner,
  currentUserId,
  currentUserName,
  branchMap,
  canApproveAndDisburse,
  canReview,
  onChanged,
}: PendingAdvanceRequestsQueueProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const printAudit = usePrintAudit();
  const currentPeriod = useMemo(() => currentBaghdadMonth(), []);

  const queueQ = trpc.payroll.advancesList.useQuery(
    { branchId, period: currentPeriod },
    { enabled: can("payroll.advancesList") },
  );

  const pendingItems = useMemo(
    () =>
      (queueQ.data ?? []).filter(
        (r) =>
          !r.financiallyDisbursed &&
          r.requestId != null &&
          (r.status === "PENDING_APPROVAL" || r.status === "APPROVED"),
      ),
    [queueQ.data],
  );

  const [activeTarget, setActiveTarget] = useState<QueueAdvanceRow | null>(null);
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [note, setNote] = useState("");
  const reqIdRef = useRef<string>(crypto.randomUUID());

  const rejectMut = trpc.hrEnterprise.loans.review.useMutation({
    onSuccess: async () => {
      notify.ok("تم رفض طلب السلفة دون أثر مالي");
      await queueQ.refetch();
      await onChanged();
    },
    onError: (err) => notify.err(err),
  });

  const approveDisburseMut = trpc.payroll.approveAndDisburseAdvanceRequest.useMutation({
    onSuccess: async (res) => {
      reqIdRef.current = crypto.randomUUID();
      setActiveTarget(null);
      setNote("");
      notify.ok(`تم اعتماد وصرف السلفة (${res.voucherNumber}) ومزامنة مسيّر الشهر`);
      await queueQ.refetch();
      await onChanged();
      await printVoucherWithAudit({
        receiptId: res.receiptId,
        mode: "thermal",
        fetchVoucher: async (rid) =>
          res.voucher ?? (can("vouchers.get") ? await utils.vouchers.get.fetch({ receiptId: rid }) : null),
        branchMap,
        runPrintAudit: can("printAudit.requestTreasury")
          ? (inp) => printAudit.run(inp)
          : (inp) =>
              Promise.resolve(
                inp.open({
                  requestId: crypto.randomUUID(),
                  actorName: currentUserName ?? "",
                  requestedAt: new Date().toISOString(),
                  reprint: false,
                }),
              ),
        onError: (err) => notify.err(err),
      });
    },
    onError: (err) => notify.err(err),
  });

  if (pendingItems.length === 0) return null;

  const railValid = isEmployeePaymentRailValid(rail);
  const nonOwnerInvalidRail = !isOwner && (rail.paymentMethod !== "CASH" || rail.cashBucket !== "DRAWER");

  return (
    <>
      <Card className="border-primary/30 bg-primary/[0.02]">
        <CardHeader className="pb-2.5">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <Clock className="size-4 text-primary" aria-hidden />
            طابور طلبات السلف بانتظار الاعتماد والصرف ({pendingItems.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {pendingItems.map((item) => {
            const installments = Number(item.installmentsCount ?? 1);
            const isMultiMonth = installments > 1;
            const isSelfOrMaker =
              !isOwner &&
              currentUserId != null &&
              (Number(item.createdBy ?? 0) === currentUserId ||
                Number(item.employeeUserId ?? 0) === currentUserId);
            const ownerRequired = !isOwner && isMultiMonth;
            const suggestedMethod = item.requestedPaymentMethod ?? item.preferredPayoutMethod;

            return (
              <div
                key={item.rowKey}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background p-3 text-sm"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <EmpAvatar name={item.employeeName} sizePx={32} />
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{item.employeeName}</span>
                      {item.branchName && (
                        <span className="text-xs text-muted-foreground">({item.branchName})</span>
                      )}
                      <span className="inline-block rounded-full px-2 py-0.5 text-[11px] badge-status-pending">
                        {loanRequestStatusLabel(item.workflowStatus)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <strong className="text-foreground tabular-nums" dir="ltr">
                        {iqd(item.amount)} د.ع
                      </strong>
                      <span>
                        {isMultiMonth
                          ? `قرض مقسّط (${installments} شهر × ${iqd(item.monthlyDeduction ?? item.amount)} د.ع)`
                          : `سلفة شهر ${item.payrollPeriod ?? currentPeriod}`}
                      </span>
                      {suggestedMethod && (
                        <span>
                          القناة المفضّلة: {paymentMethodProse(suggestedMethod)}
                          {suggestedMethod === "CASH" && item.requestedCashBucket
                            ? ` — ${CASH_BUCKET_LABELS[item.requestedCashBucket]}`
                            : ""}
                        </span>
                      )}
                      <span dir="ltr">{fmtDate(item.grantedAt)}</span>
                    </div>
                    {item.reason && (
                      <div className="text-xs text-muted-foreground">السبب: {item.reason}</div>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {isSelfOrMaker ? (
                    <span className="text-xs text-muted-foreground">يتطلب مراجعاً مستقلاً أو المالك</span>
                  ) : ownerRequired ? (
                    <span className="text-xs text-muted-foreground">محصور باعتماد وصرف المالك</span>
                  ) : (
                    canApproveAndDisburse && (
                      <Button
                        type="button"
                        size="sm"
                        className="gap-1.5"
                        disabled={approveDisburseMut.isPending || rejectMut.isPending}
                        onClick={() => {
                          reqIdRef.current = crypto.randomUUID();
                          setRail(buildInitialRailForTarget(item, isOwner));
                          setNote("");
                          setActiveTarget(item);
                        }}
                      >
                        <CheckCircle2 className="size-3.5" aria-hidden />
                        اعتماد وصرف
                      </Button>
                    )
                  )}

                  {item.status === "PENDING_APPROVAL" && canReview && !isSelfOrMaker && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="text-destructive gap-1"
                      disabled={rejectMut.isPending || approveDisburseMut.isPending}
                      onClick={async () => {
                        const ok = await confirm({
                          variant: "danger",
                          title: `رفض طلب سلفة ${item.employeeName}`,
                          description: `سيُرفض طلب السلفة بمبلغ ${iqd(item.amount)} د.ع دون أي أثر مالي.`,
                          confirmText: "رفض الطلب",
                        });
                        if (ok && item.requestId != null) {
                          rejectMut.mutate({
                            id: item.requestId,
                            action: "REJECT",
                            rejectionReason: "تم الرفض من طابور الاعتماد",
                          });
                        }
                      }}
                    >
                      <X className="size-3.5" aria-hidden />
                      رفض
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Dialog
        open={activeTarget != null}
        onOpenChange={(next) => !next && !approveDisburseMut.isPending && setActiveTarget(null)}
      >
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              اعتماد وصرف السلفة{activeTarget ? ` — ${activeTarget.employeeName}` : ""}
            </DialogTitle>
          </DialogHeader>
          {activeTarget && (
            <div className="space-y-3 py-1 text-sm">
              <div className="rounded border bg-muted/30 p-2.5 text-xs space-y-1">
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">المبلغ:</span>
                  <strong dir="ltr" className="tabular-nums">{iqd(activeTarget.amount)} د.ع</strong>
                </div>
                {activeTarget.reason && (
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">السبب:</span>
                    <span>{activeTarget.reason}</span>
                  </div>
                )}
              </div>

              <EmployeePaymentRailFields
                idPrefix="queue-adv-disburse"
                direction="OUT"
                branchId={activeTarget.branchId}
                amount={String(activeTarget.amount)}
                isOwner={isOwner}
                value={rail}
                onChange={(nextRail) => {
                  reqIdRef.current = crypto.randomUUID();
                  setRail(nextRail);
                }}
              />

              {nonOwnerInvalidRail && (
                <p
                  role="alert"
                  className="rounded border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive"
                >
                  الاعتماد والصرف الفوري لغير المالك متاح نقداً من درج ورديتك المفتوحة فقط.
                </p>
              )}

              <div className="space-y-1">
                <Label htmlFor="queue-adv-note">ملاحظة الصرف (اختياري)</Label>
                <Input
                  id="queue-adv-note"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={255}
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={approveDisburseMut.isPending}
              onClick={() => setActiveTarget(null)}
            >
              {ACTION_LABELS.cancel}
            </Button>
            <Button
              type="button"
              disabled={
                !activeTarget ||
                activeTarget.requestId == null ||
                !railValid ||
                nonOwnerInvalidRail ||
                approveDisburseMut.isPending
              }
              onClick={() => {
                if (!activeTarget || activeTarget.requestId == null) return;
                approveDisburseMut.mutate({
                  id: activeTarget.requestId,
                  paymentMethod: rail.paymentMethod,
                  cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                  shiftId:
                    rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
                      ? rail.shiftId
                      : null,
                  referenceNumber:
                    rail.paymentMethod !== "CASH" ? rail.referenceNumber.trim() || null : null,
                  cardLastFour:
                    rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() || null : null,
                  clientRequestId: reqIdRef.current,
                  note: note.trim() || null,
                });
              }}
            >
              {approveDisburseMut.isPending ? ACTION_LABELS.processing : "اعتماد وصرف وطباعة السند"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
