import { useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  advanceSourceTypeLabel,
  loanRequestStatusLabel,
} from "@shared/hr";
import { MoneyInput } from "@/components/form/MoneyInput";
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
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D, fmtAr, moneyInput } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, HandCoins, Plus } from "lucide-react";

function requestBadgeTone(status: string): string {
  if (status === "DISBURSED") return "badge-status-active";
  if (status === "REJECTED") return "bg-destructive/10 text-destructive";
  if (status === "CANCELLED") return "bg-muted text-muted-foreground";
  return "badge-status-pending";
}

export function MyAdvanceSelfServiceCard() {
  const utils = trpc.useUtils();
  const dashQ = trpc.payroll.myAdvanceDashboard.useQuery(undefined, {
    staleTime: 30_000,
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const reqIdRef = useRef<string>(crypto.randomUUID());

  const requestMut = trpc.payroll.requestMyAdvance.useMutation({
    onSuccess: async () => {
      reqIdRef.current = crypto.randomUUID();
      setAmount("");
      setReason("");
      setDialogOpen(false);
      await utils.payroll.myAdvanceDashboard.invalidate();
      notify.ok("تم إرسال طلب السلفة بنجاح وبانتظار الاعتماد والصرف");
    },
    onError: (err) => notify.err(err),
  });

  const data = dashQ.data;
  if (!data?.linkedEmployee || !data.capacity) {
    return null;
  }

  const { linkedEmployee, capacity, activeAdvances, recentRequests } = data;
  const availableDec = D(capacity.availableCapacity);
  const totalActiveRemaining = activeAdvances.reduce(
    (sum, item) => sum.plus(D(item.remaining)),
    D(0),
  );

  const amountDec = moneyInput(amount);
  const amountValid = amount.trim() !== "" && amountDec.gt(0);
  const overCapacity = amountValid && amountDec.gt(availableDec);
  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= 3 && trimmedReason.length <= 255;
  const canOpenDialog = !capacity.blocked && availableDec.gt(0);
  const canSubmit =
    canOpenDialog &&
    amountValid &&
    !overCapacity &&
    reasonValid &&
    !requestMut.isPending;

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base flex items-center gap-2">
            <HandCoins className="size-4 text-primary" aria-hidden />
            <span>
              سلفي وطلب السلفة الشهرية —{" "}
              <bdi dir="ltr">{capacity.period}</bdi>
            </span>
          </CardTitle>
          <Button
            type="button"
            size="sm"
            className="gap-1.5"
            disabled={!canOpenDialog}
            onClick={() => {
              reqIdRef.current = crypto.randomUUID();
              setAmount("");
              setReason("");
              setDialogOpen(true);
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            طلب سلفة
          </Button>
        </CardHeader>

        <CardContent className="space-y-3 text-sm">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div className="rounded-lg border bg-muted/20 p-3">
              <div className="text-xs text-muted-foreground">
                المتاح لطلب سلفة هذا الشهر
              </div>
              <div
                className="mt-1 text-lg font-bold tabular-nums text-primary"
                dir="ltr"
              >
                {iqd(capacity.availableCapacity)} د.ع
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                الأجر المكتسب حتى اليوم:{" "}
                <bdi dir="ltr">{iqd(capacity.earnedToDate)}</bdi> د.ع
              </div>
            </div>

            <div className="rounded-lg border bg-muted/20 p-3">
              <div className="text-xs text-muted-foreground">
                السلف والقروض القائمة عليّ
              </div>
              <div
                className={`mt-1 text-lg font-bold tabular-nums ${
                  totalActiveRemaining.gt(0) ? "text-money-negative" : ""
                }`}
                dir="ltr"
              >
                {iqd(totalActiveRemaining.toFixed(2))} د.ع
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                عدد السجلات النشطة: {activeAdvances.length}
              </div>
            </div>

            <div className="rounded-lg border bg-muted/20 p-3">
              <div className="text-xs text-muted-foreground">
                طلبات معلّقة قيد المراجعة
              </div>
              <div className="mt-1 text-lg font-bold tabular-nums" dir="ltr">
                {iqd(capacity.reservedPendingAmount)} د.ع
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                الموظف: {linkedEmployee.name}
              </div>
            </div>
          </div>

          {capacity.blockers.length > 0 && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive space-y-1"
            >
              {capacity.blockers.map((b) => (
                <div key={b} className="flex items-start gap-1.5">
                  <AlertTriangle className="size-3.5 mt-0.5 shrink-0" aria-hidden />
                  <span>{b}</span>
                </div>
              ))}
            </div>
          )}

          {activeAdvances.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-muted-foreground">
                السلف والأقساط الجارية
              </div>
              <div className="space-y-1.5">
                {activeAdvances.map((adv) => (
                  <div
                    key={adv.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                  >
                    <div>
                      <span className="font-medium">
                        {advanceSourceTypeLabel(adv.sourceType)}
                      </span>
                      {adv.payrollPeriod ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · شهر الخصم <bdi dir="ltr">{adv.payrollPeriod}</bdi>
                        </span>
                      ) : adv.monthlyDeduction ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · القسط الشهري{" "}
                          <bdi dir="ltr">{iqd(adv.monthlyDeduction)}</bdi> د.ع
                          {adv.deferredForPeriod
                            ? ` (مؤجل لشهر ${adv.deferredForPeriod})`
                            : ""}
                        </span>
                      ) : null}
                    </div>
                    <div className="tabular-nums font-semibold" dir="ltr">
                      المتبقي {iqd(adv.remaining)} / {iqd(adv.amount)} د.ع
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {recentRequests.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-muted-foreground">
                آخر طلبات السلف
              </div>
              <div className="space-y-1.5">
                {recentRequests.slice(0, 5).map((req) => (
                  <div
                    key={req.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold tabular-nums" dir="ltr">
                          {iqd(req.amount)} د.ع
                        </span>
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-[11px] ${requestBadgeTone(req.status)}`}
                        >
                          {loanRequestStatusLabel(req.status)}
                        </span>
                        {req.voucherNumber && (
                          <span
                            className="font-mono text-[11px] text-muted-foreground"
                            dir="ltr"
                          >
                            {req.voucherNumber}
                          </span>
                        )}
                      </div>
                      {req.reason && (
                        <div className="text-muted-foreground truncate">
                          {req.reason}
                        </div>
                      )}
                      {req.rejectionReason && req.status === "REJECTED" && (
                        <div className="text-destructive">
                          سبب الرفض: {req.rejectionReason}
                        </div>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-foreground" dir="ltr">
                      {fmtDate(req.createdAt)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => !next && !requestMut.isPending && setDialogOpen(false)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>طلب سلفة راتبية لهذا الشهر</DialogTitle>
          </DialogHeader>
          <form
            className="space-y-3 py-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (!canSubmit) return;
              requestMut.mutate({
                amount: amountDec.toFixed(2),
                reason: trimmedReason,
                clientRequestId: reqIdRef.current,
              });
            }}
          >
            <div className="rounded border bg-muted/30 p-2.5 text-xs flex justify-between gap-2">
              <span className="text-muted-foreground">
                الحد الأقصى المتاح اليوم:
              </span>
              <strong dir="ltr" className="tabular-nums">
                {fmtAr(capacity.availableCapacity)} د.ع
              </strong>
            </div>

            <div className="space-y-1">
              <Label htmlFor="self-adv-amount">المبلغ (د.ع)</Label>
              <MoneyInput
                id="self-adv-amount"
                value={amount}
                onChange={(val) => {
                  reqIdRef.current = crypto.randomUUID();
                  setAmount(val);
                }}
                decimals={0}
                max={capacity.availableCapacity}
                placeholder="0"
                ariaLabel="مبلغ السلفة المطلوب"
              />
              {overCapacity && (
                <p role="alert" className="text-xs text-destructive">
                  المبلغ يتجاوز المتاح لطلب السلفة هذا الشهر (
                  {fmtAr(capacity.availableCapacity)} د.ع).
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="self-adv-reason">السبب</Label>
              <Input
                id="self-adv-reason"
                value={reason}
                onChange={(e) => {
                  reqIdRef.current = crypto.randomUUID();
                  setReason(e.target.value);
                }}
                maxLength={255}
                placeholder="اكتب سبباً مختصراً لطلب السلفة…"
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={requestMut.isPending}
                onClick={() => setDialogOpen(false)}
              >
                {ACTION_LABELS.cancel}
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {requestMut.isPending ? ACTION_LABELS.saving : "إرسال الطلب"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
