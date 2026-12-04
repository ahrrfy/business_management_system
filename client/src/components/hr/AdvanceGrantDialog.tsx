import { useEffect, useRef, useState } from "react";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { D, fmtAr, moneyInput } from "@/lib/money";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CASH_BUCKET_LABELS, type LoanCashBucket } from "@shared/hr";
import { selectClsSm } from "@/lib/ui/formStyles";

export interface AdvanceGrantDialogProps {
  open: boolean;
  isOwner: boolean;
  onClose: () => void;
  onDone: () => void;
  defaultEmployeeId?: number | null;
  lockedEmployeeId?: number | null;
}

export function AdvanceGrantDialog({
  open,
  isOwner,
  onClose,
  onDone,
  defaultEmployeeId = null,
  lockedEmployeeId = null,
}: AdvanceGrantDialogProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const initialId =
    lockedEmployeeId != null
      ? String(lockedEmployeeId)
      : defaultEmployeeId != null
        ? String(defaultEmployeeId)
        : "";
  const [employeeId, setEmployeeId] = useState<string>(initialId);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [execMode, setExecMode] = useState<
    "REQUEST_ONLY" | "REQUEST_AND_DISBURSE"
  >("REQUEST_ONLY");
  const [cashBucket, setCashBucket] = useState<LoanCashBucket>("TREASURY");

  useEffect(() => {
    if (!open) return;
    if (lockedEmployeeId != null) {
      setEmployeeId(String(lockedEmployeeId));
    } else if (defaultEmployeeId != null && !employeeId) {
      setEmployeeId(String(defaultEmployeeId));
    }
  }, [open, lockedEmployeeId, defaultEmployeeId, employeeId]);

  const empsQ = trpc.employees.list.useQuery(
    { status: "active", limit: 200 },
    { enabled: can("employees.list") && open },
  );
  const emps = empsQ.data?.rows ?? [];
  const selected = emps.find((emp) => String(emp.id) === employeeId);

  const balQ = trpc.payroll.advanceBalance.useQuery(
    { employeeId: Number(employeeId) },
    {
      enabled: can("payroll.advanceBalance") && open && !!employeeId,
      staleTime: 0,
    },
  );

  const capacity = balQ.data?.capacity;
  const maxAvailable = D(capacity?.maxAvailable ?? 0);
  const amountValue = moneyInput(amount);
  const amountValid = amount.trim() !== "" && amountValue.gt(0);
  const overAvailable = amountValid && amountValue.gt(maxAvailable);

  const reqIdRef = useRef<string>(crypto.randomUUID());
  const grantM = trpc.payroll.advanceGrant.useMutation({
    onSuccess: (res) => {
      reqIdRef.current = crypto.randomUUID();
      notify.ok(
        res.status === "DISBURSED"
          ? `تم طلب واعتماد وصرف السلفة #${res.id} وربطها بمسيّر الشهر`
          : res.status === "APPROVED"
            ? `سجل واعتمد طلب السلفة #${res.id} تلقائياً؛ جاهز للصرف`
            : `سجل طلب السلفة #${res.id} بلا أثر نقدي؛ ينتظر الاعتماد ثم الصرف`,
      );
      setEmployeeId(lockedEmployeeId != null ? String(lockedEmployeeId) : "");
      setAmount("");
      setNote("");
      setExecMode("REQUEST_ONLY");
      onClose();
      onDone();
    },
    onError: (err) => notify.err(err),
  });

  const canSave =
    !!employeeId &&
    !!selected?.branchId &&
    amountValid &&
    !overAvailable &&
    maxAvailable.gt(0) &&
    !capacity?.blocked &&
    !balQ.isFetching &&
    !balQ.isError &&
    !grantM.isPending;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>منح سلفة موظف</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div>
            <Label htmlFor="adv-emp">الموظف</Label>
            <AppSelect
              id="adv-emp"
              className={`${selectClsSm} w-full h-9`}
              value={employeeId}
              disabled={lockedEmployeeId != null}
              onValueChange={(next) => {
                if (next !== employeeId) {
                  setAmount("");
                  setNote("");
                  reqIdRef.current = crypto.randomUUID();
                }
                setEmployeeId(next);
              }}
            >
              <option value="">اختر موظفاً…</option>
              {emps.map((emp) => (
                <option key={emp.id} value={String(emp.id)}>
                  {emp.fullName}
                  {emp.branchName ? ` — ${emp.branchName}` : ""}
                </option>
              ))}
            </AppSelect>
            {!!employeeId && balQ.data && D(balQ.data.balance).gt(0) && (
              <p className="text-xs text-money-negative mt-1">
                عليه ذمم سلف نشطة متبقّيها {iqd(balQ.data.balance)} د.ع (
                {balQ.data.activeCount} سجل).
              </p>
            )}
            {!!employeeId && capacity && (
              <div className="mt-2 rounded border bg-muted/30 p-2 text-xs space-y-1">
                <div className="flex justify-between gap-3">
                  <span>الحد المتاح حتى {capacity.asOf}</span>
                  <strong dir="ltr">{fmtAr(capacity.maxAvailable)}</strong>
                </div>
                <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t pt-2 text-muted-foreground">
                  <dt>الأجر المؤكد حتى اليوم</dt>
                  <dd dir="ltr">{fmtAr(capacity.earnedCompensation)}</dd>
                  <dt>إضافات معتمدة</dt>
                  <dd dir="ltr">+ {fmtAr(capacity.approvedAdditions)}</dd>
                  <dt>استقطاعات إلزامية</dt>
                  <dd dir="ltr">− {fmtAr(capacity.mandatoryDeductions)}</dd>
                  <dt>سلف راتبية مصروفة لهذا الشهر</dt>
                  <dd dir="ltr">− {fmtAr(capacity.existingSalaryAdvances)}</dd>
                  <dt>ذمم أخرى وتاريخية محجوزة لحين المطابقة</dt>
                  <dd dir="ltr">− {fmtAr(capacity.otherEmployeeDeductions)}</dd>
                  <dt>طلبات هذا الشهر المحجوزة</dt>
                  <dd dir="ltr">− {fmtAr(capacity.reservedRequests)}</dd>
                </dl>
                {capacity.excludedAttendanceDates.length > 0 && (
                  <p className="text-[var(--sem-warn)]" role="status">
                    استُبعدت مؤقتاً مساهمة الحضور للأيام المفتوحة أو غير المحسومة (
                    {capacity.excludedAttendanceDates.join("، ")})؛ وتبقى مصادر
                    الأجر المؤكدة الأخرى محسوبة أعلاه.
                  </p>
                )}
                {capacity.warnings.map((warning) => (
                  <p key={warning} className="text-[var(--sem-warn)]" role="status">
                    {warning}
                  </p>
                ))}
                {capacity.blockers.map((blocker) => (
                  <p key={blocker} className="text-money-negative" role="alert">
                    {blocker}
                  </p>
                ))}
              </div>
            )}
            {!!employeeId && selected && !selected.branchId && (
              <p className="text-xs text-money-negative mt-1" role="alert">
                الموظف غير مسند إلى فرع — يلزم إسناد الموظف إلى فرع من شاشة
                الموظفين قبل صرف السلفة.
              </p>
            )}
          </div>
          <div>
            <Label htmlFor="adv-amount">المبلغ (د.ع)</Label>
            <MoneyInput
              id="adv-amount"
              value={amount}
              onChange={setAmount}
              decimals={0}
              placeholder="0"
              ariaLabel="مبلغ السلفة"
              max={capacity?.maxAvailable}
              expectedRange={{ min: 1, max: maxAvailable.toNumber() }}
            />
            <p className="text-xs text-muted-foreground mt-1">
              هذا يسجل طلباً فقط. لا يخرج النقد إلا بعد الاعتماد وعند تنفيذ
              الصرف من درج وردية المنفّذ، ثم يُخصم كاملاً من راتب{" "}
              {capacity?.period ?? "الشهر الجاري"}.
            </p>
            {overAvailable && (
              <p className="text-xs text-money-negative mt-1" role="alert">
                المبلغ يتجاوز الحد المتاح ({fmtAr(capacity?.maxAvailable ?? 0)}{" "}
                د.ع).
              </p>
            )}
          </div>
          <div>
            <Label htmlFor="adv-note">ملاحظة (اختياري)</Label>
            <Input
              id="adv-note"
              value={note}
              onChange={(ev) => setNote(ev.target.value)}
              maxLength={200}
            />
          </div>
          {isOwner && (
            <div className="space-y-2 rounded border bg-muted/30 p-2.5 text-xs">
              <div>
                <Label htmlFor="adv-exec-mode">طريقة التنفيذ (صلاحية المالك)</Label>
                <AppSelect
                  id="adv-exec-mode"
                  className={`${selectClsSm} w-full h-9 mt-1`}
                  value={execMode}
                  onValueChange={(val) =>
                    setExecMode(val as "REQUEST_ONLY" | "REQUEST_AND_DISBURSE")
                  }
                >
                  <option value="REQUEST_ONLY">
                    تسجيل طلب سلفة فقط (بلا صرف نقدي)
                  </option>
                  <option value="REQUEST_AND_DISBURSE">
                    طلب واعتماد وصرف فوري
                  </option>
                </AppSelect>
              </div>
              {execMode === "REQUEST_AND_DISBURSE" && (
                <div>
                  <Label htmlFor="adv-exec-bucket">مصدر الصرف الفوري</Label>
                  <AppSelect
                    id="adv-exec-bucket"
                    className={`${selectClsSm} w-full h-9 mt-1`}
                    value={cashBucket}
                    onValueChange={(val) => setCashBucket(val as LoanCashBucket)}
                  >
                    <option value="TREASURY">
                      {CASH_BUCKET_LABELS.TREASURY}
                    </option>
                    <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
                  </AppSelect>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            onClick={() => {
              if (!selected || !selected.branchId) {
                notify.err(
                  "الموظف غير مسند إلى فرع — يلزم إسناد الموظف إلى فرع أولاً.",
                );
                return;
              }
              if (
                !amountValid ||
                overAvailable ||
                !capacity ||
                capacity.blocked ||
                balQ.isFetching ||
                balQ.isError ||
                !maxAvailable.gt(0)
              ) {
                return;
              }
              const immediate = isOwner && execMode === "REQUEST_AND_DISBURSE";
              grantM.mutate({
                employeeId: Number(selected.id),
                branchId: Number(selected.branchId),
                amount: amountValue.toFixed(2),
                note: note.trim() || null,
                clientRequestId: reqIdRef.current,
                disburseImmediately: immediate || undefined,
                cashBucket: immediate ? cashBucket : undefined,
              });
            }}
            disabled={!can("payroll.advanceGrant") || !canSave}
          >
            {grantM.isPending
              ? ACTION_LABELS.saving
              : isOwner && execMode === "REQUEST_AND_DISBURSE"
                ? "طلب واعتماد وصرف فوري"
                : "تسجيل طلب السلفة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
