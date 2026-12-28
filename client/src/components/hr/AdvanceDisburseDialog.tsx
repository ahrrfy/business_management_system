import { useEffect, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CASH_BUCKET_LABELS, type LoanCashBucket } from "@shared/hr";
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
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, RefreshCcw } from "lucide-react";

export interface AdvanceDisburseTarget {
  requestId: number;
  employeeName: string;
  amount: string;
  payrollPeriod?: string | null;
}

export function AdvanceDisburseDialog({
  open,
  target,
  isOwner,
  onClose,
  onDisbursed,
}: {
  open: boolean;
  target: AdvanceDisburseTarget | null;
  isOwner: boolean;
  onClose: () => void;
  onDisbursed: () => Promise<void> | void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const printVoucher = useSafeHrVoucherPrinter(can);
  const [cashBucket, setCashBucket] = useState<LoanCashBucket>("DRAWER");
  const [printMode, setPrintMode] = useState<"thermal" | "a4">("thermal");

  useEffect(() => {
    if (open) {
      setCashBucket("DRAWER");
    }
  }, [open, target?.requestId]);

  const effectiveBucket: LoanCashBucket = isOwner ? cashBucket : "DRAWER";

  const readinessQ = trpc.hrEnterprise.loans.disburseReadiness.useQuery(
    { id: target?.requestId ?? 0, cashBucket: effectiveBucket },
    { enabled: open && !!target && target.requestId > 0 },
  );

  const disburseMut = trpc.hrEnterprise.loans.disburse.useMutation({
    onSuccess: async (res) => {
      if ((res as { status?: string }).status === "PENDING_APPROVAL") {
        notify.ok(
          "تجاوز المبلغ سقف الصرف الفردي؛ رُفع سند صرف معلّق لاعتماد المالك",
        );
      } else {
        notify.ok(
          effectiveBucket === "TREASURY"
            ? "تم صرف السلفة من خزينة الفرع وربطها بمسيّر الشهر الحالي"
            : "تم صرف السلفة من درج وردية المنفّذ وربطها بمسيّر الشهر الحالي",
        );
      }
      onClose();
      await onDisbursed();
      const rid = (res as { receiptId?: number | null })?.receiptId;
      if ((res as { status?: string }).status !== "PENDING_APPROVAL" && rid) {
        await printVoucher(rid, undefined, printMode);
      }
    },
    onError: (err) => notify.err(err),
  });

  const readiness = readinessQ.data;
  const canSubmit =
    !!target &&
    !disburseMut.isPending &&
    !readinessQ.isLoading &&
    !readinessQ.isError &&
    Boolean(readiness?.ready);

  return (
    <Dialog open={open && !!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            صرف سلفة معتمدة{target ? ` — ${target.employeeName}` : ""}
          </DialogTitle>
        </DialogHeader>
        {target && (
          <div className="space-y-3 py-2 text-sm">
            <div className="rounded border bg-muted/40 p-2.5 text-xs space-y-1">
              <div className="flex justify-between gap-3">
                <span className="text-muted-foreground">مبلغ السلفة:</span>
                <strong dir="ltr" className="tabular-nums">
                  {iqd(target.amount)} د.ع
                </strong>
              </div>
              {target.payrollPeriod && (
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">شهر الخصم:</span>
                  <span dir="ltr" className="tabular-nums">
                    {target.payrollPeriod}
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="adv-disburse-bucket">مصدر الصرف النقدي</Label>
              <AppSelect
                id="adv-disburse-bucket"
                value={effectiveBucket}
                onValueChange={(v) => setCashBucket(v as LoanCashBucket)}
                className="w-full"
              >
                <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
                {isOwner && (
                  <option value="TREASURY">
                    {CASH_BUCKET_LABELS.TREASURY}
                  </option>
                )}
              </AppSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="adv-disburse-print">صيغة طباعة سند الصرف</Label>
              <AppSelect
                id="adv-disburse-print"
                value={printMode}
                onValueChange={(v) => setPrintMode(v as "thermal" | "a4")}
                className="w-full"
              >
                <option value="thermal">إيصال حراري 80مم</option>
                <option value="a4">سند رسمي A4</option>
              </AppSelect>
            </div>

            {readinessQ.isLoading && (
              <div
                role="status"
                className="rounded border border-muted p-2.5 text-xs text-muted-foreground"
              >
                {ACTION_LABELS.verifying}
              </div>
            )}

            {readinessQ.isError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive"
              >
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="size-4 shrink-0" aria-hidden />
                  تعذّر فحص جاهزية الصرف النقدي.
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  onClick={() => void readinessQ.refetch()}
                >
                  <RefreshCcw className="size-3" aria-hidden /> إعادة
                </Button>
              </div>
            )}

            {readiness && (
              <div className="rounded border bg-muted/30 p-2.5 text-xs space-y-1.5">
                {effectiveBucket === "DRAWER" && readiness.shiftId != null && (
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">رقم الوردية:</span>
                    <span dir="ltr" className="tabular-nums">
                      #{readiness.shiftId}
                    </span>
                  </div>
                )}
                {readiness.availableBefore != null && (
                  <>
                    <div className="flex justify-between gap-3">
                      <span className="text-muted-foreground">
                        الرصيد المتاح قبل الصرف:
                      </span>
                      <span dir="ltr" className="tabular-nums font-medium">
                        {iqd(readiness.availableBefore)} د.ع
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="text-muted-foreground">
                        الرصيد المتبقي بعد الصرف:
                      </span>
                      <span dir="ltr" className="tabular-nums font-medium">
                        {iqd(readiness.availableAfter ?? 0)} د.ع
                      </span>
                    </div>
                  </>
                )}
                {readiness.blockers.length > 0 && (
                  <ul
                    role="alert"
                    className="space-y-1 text-destructive list-disc pr-4 pt-1"
                  >
                    {readiness.blockers.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {ACTION_LABELS.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => {
              if (!target) return;
              disburseMut.mutate({
                id: target.requestId,
                cashBucket: effectiveBucket,
              });
            }}
          >
            {disburseMut.isPending ? ACTION_LABELS.processing : "تنفيذ الصرف"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
