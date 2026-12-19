import { useEffect, useMemo, useState } from "react";
import { Wallet } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type RunDetail = NonNullable<RouterOutputs["commissions"]["runs"]["get"]>;

export interface CommissionDisburseDialogProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  run: RunDetail | null;
  isOwner: boolean;
  defaultBranchId: number | null;
  onDisbursed: () => Promise<void> | void;
}

export function CommissionDisburseDialog({
  open,
  onOpenChange,
  run,
  isOwner,
  defaultBranchId,
  onDisbursed,
}: CommissionDisburseDialogProps) {
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: open });
  const [branchId, setBranchId] = useState<string>(
    defaultBranchId ? String(defaultBranchId) : "",
  );
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [note, setNote] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());

  const unpaidPositiveLines = useMemo(
    () =>
      (run?.lines ?? []).filter(
        (l) => D(l.commissionAmount).gt(0) && !l.standaloneReceipt,
      ),
    [run?.lines],
  );

  const totalUnpaid = useMemo(
    () =>
      round2(
        unpaidPositiveLines.reduce(
          (sum, l) => sum.plus(D(l.commissionAmount)),
          D(0),
        ),
      ).toFixed(2),
    [unpaidPositiveLines],
  );

  useEffect(() => {
    if (!open) return;
    setRail(createInitialEmployeePaymentRailValue(isOwner));
    setNote("");
    setRequestKey(crypto.randomUUID());
    const firstLineBranch =
      unpaidPositiveLines.find((l) => l.branchId != null)?.branchId ??
      defaultBranchId ??
      branchesQ.data?.[0]?.id ??
      null;
    setBranchId(firstLineBranch != null ? String(firstLineBranch) : "");
  }, [open, isOwner, defaultBranchId, branchesQ.data, unpaidPositiveLines]);

  const disburse = trpc.commissions.runs.disburse.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم صرف عمولات ${res.period} لعدد ${res.disbursedCount} موظف باجمالي ${iqd(res.totalDisbursedAmount)} د.ع`,
      );
      onOpenChange(false);
      await onDisbursed();
    },
    onError: (err) => notify.err(err),
  });

  const numericBranchId = branchId ? Number(branchId) : null;
  const railValid = isEmployeePaymentRailValid(rail);
  const canSubmit =
    !disburse.isPending &&
    unpaidPositiveLines.length > 0 &&
    railValid &&
    (numericBranchId != null && numericBranchId > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            صرف العمولات المستقل — {run?.period ?? ""}
          </DialogTitle>
          <DialogDescription>
            يصرف هذا المسار العمولات المعتمدة بسندات صرف محاسبية مستقلة دون انتظار او تعطيل مسير الرواتب، مع منع ازدواج الصرف تلقائيا.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1">
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs flex items-center justify-between">
            <span className="text-muted-foreground">
              المستحقون غير المصروفين ({unpaidPositiveLines.length} موظف):
            </span>
            <span className="font-bold tabular-nums text-money-positive" dir="ltr">
              {iqd(totalUnpaid)} د.ع
            </span>
          </div>

          <div className="space-y-1">
            <Label htmlFor="comm-disburse-branch">فرع الخزينة / الصرف</Label>
            <AppSelect
              id="comm-disburse-branch"
              value={branchId}
              onValueChange={setBranchId}
              aria-label="فرع الصرف"
            >
              <option value="">اختر فرع الصرف</option>
              {(branchesQ.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </div>

          <EmployeePaymentRailFields
            idPrefix="comm-disburse-rail"
            direction="OUT"
            branchId={numericBranchId}
            amount={totalUnpaid}
            isOwner={isOwner}
            value={rail}
            onChange={setRail}
            disabled={disburse.isPending}
          />

          <div className="space-y-1">
            <Label htmlFor="comm-disburse-note">ملاحظة السند (اختياري)</Label>
            <Input
              id="comm-disburse-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="بيان اضافي يظهر في وصف سند الصرف..."
            />
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={disburse.isPending}
          >
            {ACTION_LABELS.cancel}
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() => {
              if (!run) return;
              disburse.mutate({
                runId: Number(run.id),
                branchId: numericBranchId,
                paymentMethod: rail.paymentMethod,
                cashBucket:
                  rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                shiftId:
                  rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
                    ? rail.shiftId
                    : null,
                referenceNumber: rail.referenceNumber.trim() || null,
                cardLastFour:
                  rail.paymentMethod === "CARD" && rail.cardLastFour.trim()
                    ? rail.cardLastFour.trim()
                    : null,
                note: note.trim() || null,
                clientRequestId: requestKey,
              });
            }}
          >
            <Wallet className="size-4" />{" "}
            {disburse.isPending ? ACTION_LABELS.saving : "اعتماد وصرف العمولات"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
