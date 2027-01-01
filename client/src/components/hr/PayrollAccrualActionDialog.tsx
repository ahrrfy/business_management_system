import { useEffect, useState } from "react";
import {
  EmployeePaymentRailFields,
  createInitialEmployeePaymentRailValue,
  isEmployeePaymentRailValid,
  type EmployeeLiveCashState,
  type EmployeePaymentMethod,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

export { CreateRemittanceDialog } from "@/components/hr/CreateRemittanceDialog";

type RunDetail = NonNullable<RouterOutputs["payroll"]["get"]>;
type Remittance = RouterOutputs["payroll"]["remittances"][number];
type PayrollEvent = RunDetail["accountingEvents"][number];
type PaymentSnapshot = RunDetail["employeePaymentSnapshots"][number];

export interface PayrollFinancialActionTarget {
  type: "REJECT" | "PAY" | "RETURN" | "RETURN_SALARY";
  request?: Remittance;
  event?: PayrollEvent;
  payment?: PaymentSnapshot;
}

const EMPTY_LIVE_CASH_STATE: EmployeeLiveCashState = {
  insufficient: false,
  isLoading: false,
  available: null,
  after: null,
  deficit: null,
};

function resolveActionBranchId(
  action: PayrollFinancialActionTarget | null,
  fallbackUserBranchId: number | null | undefined,
): number {
  if (action?.request?.payingBranchId != null) return Number(action.request.payingBranchId);
  const snapBranch = (action?.payment as { payingBranchId?: number | null } | undefined)?.payingBranchId;
  if (snapBranch != null) return Number(snapBranch);
  if (action?.event?.branchIdSnapshot != null) return Number(action.event.branchIdSnapshot);
  return Number(fallbackUserBranchId ?? 1);
}

export function PayrollFinancialActionDialog({
  action,
  onClose,
  onDone,
}: {
  action: PayrollFinancialActionTarget | null;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const me = trpc.auth.me.useQuery(undefined, { enabled: !!action });
  const isOwner = me.data?.isOwner === true;

  const [reason, setReason] = useState("");
  const [date, setDate] = useState("");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(true),
  );
  const [liveCashState, setLiveCashState] = useState<EmployeeLiveCashState>(EMPTY_LIVE_CASH_STATE);
  const branchesQ = trpc.branches?.list?.useQuery
    ? trpc.branches.list.useQuery(undefined, { enabled: !!action })
    : { data: [] as Array<{ id: number; name: string }> };

  useEffect(() => {
    if (!action) return;
    setReason("");
    setDate("");
    setLiveCashState(EMPTY_LIVE_CASH_STATE);
    const defaultMethod = (action.payment?.paymentMethod ?? "CASH") as EmployeePaymentMethod;
    if (
      action.type === "RETURN_SALARY" &&
      ["CASH", "CARD", "TRANSFER", "WALLET"].includes(defaultMethod) &&
      defaultMethod !== "CASH"
    ) {
      const ref = action.payment?.referenceNumber ?? "";
      setRail({
        paymentMethod: defaultMethod,
        cashBucket: null,
        shiftId: null,
        referenceNumber: ref,
        cardLastFour: defaultMethod === "CARD" && /^\d{4}$/.test(ref) ? ref : "",
      });
    } else {
      setRail(createInitialEmployeePaymentRailValue(true));
    }
  }, [action]);

  const done = async (message: string) => {
    notify.ok(message);
    setReason("");
    setDate("");
    onClose();
    await onDone();
  };

  const rejected = trpc.payroll.rejectRemittance.useMutation({
    onSuccess: () => done("تم رفض الطلب مع حفظ السبب"),
    onError: (error) => notify.err(error),
  });
  const paid = trpc.payroll.payRemittance.useMutation({
    onSuccess: () => done("تم دفع التحويل وتخصيصه على الالتزامات"),
    onError: (error) => notify.err(error),
  });
  const returned = trpc.payroll.returnRemittance.useMutation({
    onSuccess: () => done("تمت إعادة التحويل وإعادة فتح الالتزامات"),
    onError: (error) => notify.err(error),
  });
  const salaryReturned = trpc.payroll.returnSalaryPayment.useMutation({
    onSuccess: () => done("تم إثبات إعادة دفعة الراتب بإيصال قبض وقيد معاكس"),
    onError: (error) => notify.err(error),
  });

  const busy = rejected.isPending || paid.isPending || returned.isPending || salaryReturned.isPending;
  const requiresReason = action?.type === "REJECT" || action?.type === "RETURN" || action?.type === "RETURN_SALARY";
  const reasonValid = !requiresReason || reason.trim().length >= 5;
  const usesRail = action != null && action.type !== "REJECT";
  const railValid = !usesRail || isEmployeePaymentRailValid(rail);

  const branchId = resolveActionBranchId(
    action,
    (me.data as { branchId?: number | null } | undefined)?.branchId,
  );
  const targetBranchName =
    (branchesQ.data ?? []).find((b) => Number(b.id) === branchId)?.name ?? `فرع #${branchId}`;
  const outCashBlocked =
    action?.type === "PAY" && (liveCashState.insufficient || liveCashState.isLoading);

  const amountStr =
    action?.request?.requestedAmount != null
      ? String(action.request.requestedAmount)
      : action?.payment?.amount != null
        ? String(action.payment.amount)
        : "0.00";

  const title =
    action?.type === "REJECT"
      ? "رفض طلب التحويل"
      : action?.type === "PAY"
        ? "دفع طلب التحويل"
        : action?.type === "RETURN"
          ? "إعادة تحويل مدفوع"
          : "إعادة دفعة راتب";

  const railPayload = {
    paymentMethod: rail.paymentMethod,
    cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
    shiftId: rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER" ? rail.shiftId : null,
    cardLastFour: rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() || null : null,
    referenceNumber: rail.paymentMethod !== "CASH" ? rail.referenceNumber.trim() || null : null,
  };

  return (
    <Dialog open={!!action} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="space-y-3 py-1">
          {requiresReason && (
            <div>
              <Label htmlFor="payroll-action-reason">السبب (إلزامي، 5 أحرف على الأقل)</Label>
              <Input id="payroll-action-reason" value={reason} onChange={(event) => setReason(event.target.value)} minLength={5} maxLength={255} />
            </div>
          )}
          {usesRail && (
            <>
              <div className="rounded-md border bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground flex justify-between gap-2">
                <span>{action?.type === "PAY" ? "فرع الصرف:" : "فرع استلام المرتجع:"}</span>
                <strong className="text-foreground">{targetBranchName}</strong>
              </div>
              <EmployeePaymentRailFields
                idPrefix="payroll-fin-action"
                direction={action?.type === "PAY" ? "OUT" : "IN"}
                branchId={branchId}
                amount={amountStr}
                isOwner={isOwner}
                value={rail}
                onChange={setRail}
                onLiveCashStateChange={setLiveCashState}
                disabled={busy}
              />
            </>
          )}
          {action?.type !== "REJECT" && (
            <div>
              <Label htmlFor="payroll-action-date">تاريخ الحركة الفعلي</Label>
              <Input id="payroll-action-date" type="date" value={date} onChange={(event) => setDate(event.target.value)} dir="ltr" />
              <p className="mt-1 text-xs text-muted-foreground">فارغ = تاريخ بغداد اليوم.</p>
            </div>
          )}
          <p className="rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground">
            الخادم يعيد التحقق من الملكية والوعاء النقدي أو المصرفي داخل المعاملة الذرية.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button
            disabled={!reasonValid || !railValid || outCashBlocked || busy}
            onClick={() => {
              if (!action) return;
              if (action.type === "REJECT" && action.request) {
                rejected.mutate({ id: Number(action.request.id), reason: reason.trim() });
              }
              if (action.type === "PAY" && action.request) {
                paid.mutate({ requestId: Number(action.request.id), paymentDate: date || null, ...railPayload });
              }
              if (action.type === "RETURN" && action.request) {
                returned.mutate({ requestId: Number(action.request.id), reason: reason.trim(), returnedAt: date || null, ...railPayload });
              }
              if (action.type === "RETURN_SALARY" && action.event) {
                salaryReturned.mutate({ accountingEventId: Number(action.event.id), reason: reason.trim(), returnedAt: date || null, ...railPayload });
              }
            }}
          >
            {busy ? "جارٍ التنفيذ…" : "تنفيذ"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
