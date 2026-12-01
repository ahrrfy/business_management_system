import { useEffect, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  CASH_BUCKET_LABELS,
  EXPIRED_ADVANCE_REMEDIATION_OPTIONS,
  type ExpiredLoanRemediationAction,
  type LoanCashBucket,
} from "@shared/hr";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface ExpiredAdvanceTarget {
  requestId: number;
  employeeName: string;
  amount: string;
  payrollPeriod: string | null;
  status: string;
}

export interface ExpiredAdvanceSubmitOverride {
  mutateAsync: (input: {
    loanRequestId: number;
    action: ExpiredLoanRemediationAction;
    reason: string;
    cashBucket?: LoanCashBucket;
    targetMode?: "OTHER_DEDUCTION" | "CURRENT_PERIOD_SALARY_ADVANCE";
    clientRequestId: string;
  }) => Promise<unknown>;
  isPending: boolean;
}

export function ExpiredAdvanceRemediationDialog({
  open,
  target,
  isOwner,
  submitOverride,
  onClose,
  onResolved,
}: {
  open: boolean;
  target: ExpiredAdvanceTarget | null;
  isOwner: boolean;
  submitOverride?: ExpiredAdvanceSubmitOverride;
  onClose: () => void;
  onResolved: () => Promise<void> | void;
}) {
  const utils = trpc.useUtils();
  const [action, setAction] = useState<ExpiredLoanRemediationAction>("CANCEL");
  const [reason, setReason] = useState("");
  const [cashBucket, setCashBucket] = useState<LoanCashBucket>("TREASURY");
  const [targetMode, setTargetMode] = useState<
    "OTHER_DEDUCTION" | "CURRENT_PERIOD_SALARY_ADVANCE"
  >("OTHER_DEDUCTION");
  const [selectedFallbackId, setSelectedFallbackId] = useState<number | null>(
    null,
  );
  const reqIdRef = useRef(newClientRequestId());

  const expiredListQ = trpc.hrEnterprise.loans.listExpired.useQuery(
    undefined,
    { enabled: open && !target },
  );

  const fallbackRows = expiredListQ.data ?? [];
  const fallbackRow =
    fallbackRows.find((r) => r.id === selectedFallbackId) ?? fallbackRows[0];
  const fallbackTarget: ExpiredAdvanceTarget | null = fallbackRow
    ? {
        requestId: fallbackRow.id,
        employeeName: fallbackRow.employeeName,
        amount: String(fallbackRow.amount),
        payrollPeriod: fallbackRow.payrollPeriod,
        status: fallbackRow.status,
      }
    : null;
  const effectiveTarget = target ?? fallbackTarget;

  useEffect(() => {
    if (open) {
      setAction("CANCEL");
      setReason("");
      setCashBucket("TREASURY");
      setTargetMode("OTHER_DEDUCTION");
      setSelectedFallbackId(null);
      reqIdRef.current = newClientRequestId();
    }
  }, [open, target?.requestId]);

  const handleResolvedSuccess = async (selectedAction: ExpiredLoanRemediationAction) => {
    reqIdRef.current = newClientRequestId();
    if (selectedAction === "CANCEL") {
      notify.ok("تم إلغاء طلب السلفة المنتهية دون أثر مالي");
    } else if (selectedAction === "REISSUE_CURRENT_PERIOD") {
      notify.ok("أُلغي الطلب المنتهي وأُعيد إنشاؤه للشهر الحالي");
    } else if (selectedAction === "DISBURSE_LATE") {
      notify.ok("تم تنفيذ الصرف المتأخر وإدراج الذمة للمسير المفتوح");
    } else {
      notify.ok("تم إثبات التسليم النقدي المسبق وإدراج الاستقطاع في المسير القادم");
    }
    await utils.hrEnterprise.loans.listExpired.invalidate();
    onClose();
    await onResolved();
  };

  const resolveMut = trpc.hrEnterprise.loans.resolveExpired.useMutation({
    onSuccess: async (res) => {
      await handleResolvedSuccess(res.action);
    },
    onError: (err) => notify.err(err),
  });
  const isSubmitting = submitOverride
    ? submitOverride.isPending
    : resolveMut.isPending;

  const availableOptions = EXPIRED_ADVANCE_REMEDIATION_OPTIONS.filter(
    (opt) => !opt.ownerOnly || isOwner,
  );
  const selectedOption =
    availableOptions.find((o) => o.action === action) ?? availableOptions[0];
  const minReasonLen =
    action === "DISBURSE_LATE" || action === "RECOVER_HANDED_CASH" ? 10 : 3;
  const reasonTrimmed = reason.trim();
  const canSubmit =
    !!effectiveTarget &&
    reasonTrimmed.length >= minReasonLen &&
    !isSubmitting;

  return (
    <Dialog open={open && !!effectiveTarget} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            معالجة السلفة المنتهية
            {effectiveTarget ? ` — ${effectiveTarget.employeeName}` : ""}
          </DialogTitle>
        </DialogHeader>
        {effectiveTarget && (
          <div className="space-y-3 py-2 text-sm">
            {!target && fallbackRows.length > 1 && (
              <div className="space-y-1.5">
                <Label htmlFor="exp-adv-pick">اختر طلب السلفة المنتهي</Label>
                <AppSelect
                  id="exp-adv-pick"
                  value={String(effectiveTarget.requestId)}
                  onValueChange={(v) => setSelectedFallbackId(Number(v))}
                  className="w-full"
                >
                  {fallbackRows.map((row) => (
                    <option key={row.id} value={String(row.id)}>
                      #{row.id} — {row.employeeName} ({iqd(row.amount)} د.ع /{" "}
                      {row.payrollPeriod})
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            <div className="rounded border bg-muted/40 p-2.5 text-xs space-y-1">
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">طلب رقم:</span>
                <span dir="ltr" className="tabular-nums font-medium">
                  #{effectiveTarget.requestId}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">مبلغ السلفة:</span>
                <strong dir="ltr" className="tabular-nums">
                  {iqd(effectiveTarget.amount)} د.ع
                </strong>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">شهر الطلب الأصلي:</span>
                <span dir="ltr" className="tabular-nums">
                  {effectiveTarget.payrollPeriod ?? "—"}
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="exp-adv-action">إجراء المعالجة</Label>
              <AppSelect
                id="exp-adv-action"
                value={action}
                onValueChange={(v) => setAction(v as ExpiredLoanRemediationAction)}
                className="w-full"
              >
                {availableOptions.map((opt) => (
                  <option key={opt.action} value={opt.action}>
                    {opt.label}
                  </option>
                ))}
              </AppSelect>
              {selectedOption && (
                <p className="text-xs text-muted-foreground">
                  {selectedOption.description}
                </p>
              )}
            </div>

            {action === "DISBURSE_LATE" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="exp-adv-bucket">مصدر النقد اليوم</Label>
                  <AppSelect
                    id="exp-adv-bucket"
                    value={cashBucket}
                    onValueChange={(v) => setCashBucket(v as LoanCashBucket)}
                    className="w-full"
                  >
                    <option value="TREASURY">
                      {CASH_BUCKET_LABELS.TREASURY}
                    </option>
                    <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
                  </AppSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="exp-adv-mode">تصنيف الاستقطاع</Label>
                  <AppSelect
                    id="exp-adv-mode"
                    value={targetMode}
                    onValueChange={(v) =>
                      setTargetMode(
                        v as
                          | "OTHER_DEDUCTION"
                          | "CURRENT_PERIOD_SALARY_ADVANCE",
                      )
                    }
                    className="w-full"
                  >
                    <option value="OTHER_DEDUCTION">
                      ذمة خصم بالمسير المفتوح القادم
                    </option>
                    <option value="CURRENT_PERIOD_SALARY_ADVANCE">
                      سلفة راتبية للشهر الجاري (ضمن السعة)
                    </option>
                  </AppSelect>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="exp-adv-reason">
                سبب وتوثيق المعالجة (لا يقل عن {minReasonLen} أحرف)
              </Label>
              <Textarea
                id="exp-adv-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                placeholder={
                  action === "RECOVER_HANDED_CASH"
                    ? "مثال: إقرار بتسليم المبلغ نقداً للموظف خلال شهر الطلب دون استكمال الصرف على النظام..."
                    : "اذكر سبب الإجراء أو تفاصيل التسوية..."
                }
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {ACTION_LABELS.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={async () => {
              if (!effectiveTarget) return;
              const ok = await confirm({
                variant:
                  action === "DISBURSE_LATE" || action === "RECOVER_HANDED_CASH"
                    ? "warning"
                    : "danger",
                title: `تأكيد معالجة طلب السلفة #${effectiveTarget.requestId}`,
                description: selectedOption?.description ?? "",
                confirmText: "تنفيذ المعالجة",
              });
              if (!ok) return;
              const payload = {
                loanRequestId: effectiveTarget.requestId,
                action,
                reason: reasonTrimmed,
                cashBucket: action === "DISBURSE_LATE" ? cashBucket : undefined,
                targetMode: action === "DISBURSE_LATE" ? targetMode : undefined,
                clientRequestId: reqIdRef.current,
              };
              if (submitOverride) {
                try {
                  await submitOverride.mutateAsync(payload);
                  await handleResolvedSuccess(action);
                } catch (err) {
                  notify.err(err);
                }
                return;
              }
              resolveMut.mutate(payload);
            }}
          >
            {isSubmitting ? ACTION_LABELS.processing : "تنفيذ المعالجة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
