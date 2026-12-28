import { useEffect, useRef, useState } from "react";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { createInitialEmployeePaymentRailValue, EmployeePaymentRailFields, isEmployeePaymentRailValid, type EmployeePaymentRailValue } from "@/components/hr/EmployeePaymentRailFields";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc } from "@/lib/trpc";
import { D, fmtAr, moneyInput, round2 } from "@/lib/money";
import { ACTION_LABELS } from "@shared/actionLabels";
import { selectClsSm } from "@/lib/ui/formStyles";

export interface AdvanceGrantDialogProps {
  open: boolean;
  isOwner: boolean;
  onClose: () => void;
  onDone: () => void;
  defaultEmployeeId?: number | null;
  lockedEmployeeId?: number | null;
  defaultBranchId?: number | null;
}

export function AdvanceGrantDialog({
  open,
  isOwner,
  onClose,
  onDone,
  defaultEmployeeId = null,
  lockedEmployeeId = null,
  defaultBranchId = null,
}: AdvanceGrantDialogProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const printVoucher = useSafeHrVoucherPrinter(can);
  const initialId =
    lockedEmployeeId != null
      ? String(lockedEmployeeId)
      : defaultEmployeeId != null
        ? String(defaultEmployeeId)
        : "";
  const [employeeId, setEmployeeId] = useState<string>(initialId);
  const [amount, setAmount] = useState("");
  const [installmentsInput, setInstallmentsInput] = useState("1");
  const [note, setNote] = useState("");
  const [execMode, setExecMode] = useState<
    "REQUEST_AND_DISBURSE" | "REQUEST_ONLY"
  >("REQUEST_AND_DISBURSE");
  const [printMode, setPrintMode] = useState<"thermal" | "a4">("thermal");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );

  useEffect(() => {
    if (!open) return;
    if (lockedEmployeeId != null) setEmployeeId(String(lockedEmployeeId));
    else if (defaultEmployeeId != null) {
      setEmployeeId((prev) => prev || String(defaultEmployeeId));
    }
  }, [open, lockedEmployeeId, defaultEmployeeId]);

  useEffect(() => {
    setRail((prev) => ({
      ...prev,
      cashBucket:
        prev.paymentMethod === "CASH"
          ? (prev.cashBucket ?? (isOwner ? "TREASURY" : "DRAWER"))
          : null,
    }));
  }, [isOwner]);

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

  const parsedInstallments = parseInt(installmentsInput, 10);
  const installmentsValid =
    Number.isInteger(parsedInstallments) &&
    parsedInstallments >= 1 &&
    parsedInstallments <= 120;
  const installmentsCount = installmentsValid ? parsedInstallments : 1;
  const isInstallmentLoan = installmentsCount > 1;
  const computedMonthlyInstallment =
    amountValid && installmentsValid
      ? round2(amountValue.div(installmentsCount))
      : D(0);

  const overAvailable =
    !isInstallmentLoan && amountValid && amountValue.gt(maxAvailable);

  const nonOwnerFallbackToPending =
    execMode === "REQUEST_AND_DISBURSE" &&
    !isOwner &&
    (isInstallmentLoan ||
      rail.paymentMethod !== "CASH" ||
      rail.cashBucket === "TREASURY");

  const railValid =
    execMode === "REQUEST_ONLY" || isEmployeePaymentRailValid(rail);

  const reqIdRef = useRef<string>(crypto.randomUUID());
  const effectiveBranchId = selected?.branchId ?? defaultBranchId ?? null;
  const grantM = trpc.payroll.advanceGrant.useMutation({
    onSuccess: async (res) => {
      reqIdRef.current = crypto.randomUUID();
      notify.ok(
        res.status === "DISBURSED"
          ? isInstallmentLoan
            ? `تم اعتماد وصرف القرض المقسّط #${res.id} ومزامنة مسيّر الرواتب`
            : `تم اعتماد وصرف السلفة #${res.id} وربطها بمسيّر الشهر`
          : `سُجّل الطلب #${res.id} بانتظار اعتماد المالك دون إنشاء سند معلّق`,
      );
      setEmployeeId(lockedEmployeeId != null ? String(lockedEmployeeId) : "");
      setAmount("");
      setInstallmentsInput("1");
      setNote("");
      setRail(createInitialEmployeePaymentRailValue(isOwner));
      onClose();
      onDone();
      const rid = (res as { receiptId?: number | null })?.receiptId;
      if (res.status === "DISBURSED" && rid) await printVoucher(rid, undefined, printMode);
    },
    onError: (err) => notify.err(err),
  });

  const singleMonthCapacityReady =
    isInstallmentLoan ||
    (!overAvailable &&
      maxAvailable.gt(0) &&
      !capacity?.blocked &&
      !balQ.isFetching &&
      !balQ.isError);

  const canSave =
    !!employeeId &&
    effectiveBranchId != null &&
    amountValid &&
    installmentsValid &&
    singleMonthCapacityReady &&
    railValid &&
    !grantM.isPending;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isInstallmentLoan
              ? "صرف أو طلب قرض موظف مقسّط"
              : "صرف أو طلب سلفة موظف"}
          </DialogTitle>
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
                  setInstallmentsInput("1");
                  setNote("");
                  setRail((prev) => ({ ...prev, shiftId: null }));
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
                عليه ذمم سلف وقروض نشطة متبقّيها {iqd(balQ.data.balance)} د.ع (
                {balQ.data.activeCount} سجل).
              </p>
            )}
            {!!employeeId && capacity && (
              <div className="mt-2 rounded border bg-muted/30 p-2 text-xs space-y-1">
                <div className="flex justify-between gap-3">
                  <span>حد السلفة الشهرية المتاح حتى {capacity.asOf}</span>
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
                  <dt>أقساط قروض وذمم أخرى مستحقة</dt>
                  <dd dir="ltr">− {fmtAr(capacity.otherEmployeeDeductions)}</dd>
                  <dt>طلبات محجوزة</dt>
                  <dd dir="ltr">− {fmtAr(capacity.reservedRequests)}</dd>
                </dl>
                {!isInstallmentLoan &&
                  capacity.blockers.map((blocker) => (
                    <p
                      key={blocker}
                      className="text-money-negative"
                      role="alert"
                    >
                      {blocker}
                    </p>
                  ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="adv-amount">المبلغ الإجمالي (د.ع)</Label>
              <MoneyInput
                id="adv-amount"
                value={amount}
                onChange={setAmount}
                decimals={0}
                placeholder="0"
                ariaLabel="مبلغ السلفة أو القرض"
                max={!isInstallmentLoan ? capacity?.maxAvailable : undefined}
              />
              {overAvailable && (
                <p className="text-xs text-money-negative mt-1" role="alert">
                  يتجاوز الحد المتاح للسلفة الشهرية (
                  {fmtAr(capacity?.maxAvailable ?? 0)} د.ع). للقرض المقسّط زد عدد
                  الأقساط.
                </p>
              )}
            </div>

            <div>
              <Label htmlFor="adv-installments">عدد الأقساط الشهرية</Label>
              <Input
                id="adv-installments"
                type="number"
                dir="ltr"
                min={1}
                max={120}
                value={installmentsInput}
                onChange={(ev) => {
                  reqIdRef.current = crypto.randomUUID();
                  setInstallmentsInput(ev.target.value);
                }}
              />
              <p className="text-xs text-muted-foreground mt-1">
                {isInstallmentLoan && amountValid
                  ? `قرض مقسّط: القسط الشهري ${iqd(computedMonthlyInstallment.toFixed(2))} د.ع × ${installmentsCount} أشهر`
                  : `قسط واحد (1) = سلفة راتبية تُستقطع كاملةً من راتب ${capacity?.period ?? "الشهر الجاري"}`}
              </p>
            </div>
          </div>

          <div>
            <Label htmlFor="adv-exec-mode">وضع التنفيذ</Label>
            <AppSelect
              id="adv-exec-mode"
              className={`${selectClsSm} w-full h-9 mt-1`}
              value={execMode}
              onValueChange={(val) =>
                setExecMode(val as "REQUEST_AND_DISBURSE" | "REQUEST_ONLY")
              }
            >
              <option value="REQUEST_AND_DISBURSE">
                {nonOwnerFallbackToPending
                  ? "رفع طلب للاعتماد مع تثبيت قناة الدفع المطلوبة"
                  : "تنفيذ وصرف فوري ذرّي"}
              </option>
              <option value="REQUEST_ONLY">
                تسجيل طلب فقط (بلا صرف مالي الآن)
              </option>
            </AppSelect>
          </div>

          {execMode === "REQUEST_AND_DISBURSE" && (
            <EmployeePaymentRailFields
              idPrefix="adv-grant"
              direction="OUT"
              branchId={effectiveBranchId != null ? Number(effectiveBranchId) : null}
              amount={amount}
              isOwner={isOwner}
              value={rail}
              onChange={(nextRail) => {
                reqIdRef.current = crypto.randomUUID();
                setRail(nextRail);
              }}
            />
          )}

          {execMode === "REQUEST_AND_DISBURSE" && nonOwnerFallbackToPending && (
            <p
              className="rounded border bg-muted/40 p-2 text-xs text-muted-foreground"
              role="status"
            >
              الصرف الفوري لغير المالك متاح لسلفة شهر واحد نقداً من درج ورديتك
              المفتوحة؛ القرض المقسّط أو الصرف عبر الخزينة/البطاقة/التحويل/المحفظة
              يُسجَّل كطلب معلّق لاعتماد المالك دون إنشاء سند معلّق.
            </p>
          )}

          <div>
            <Label htmlFor="adv-note">السبب / الملاحظة (اختياري)</Label>
            <Input
              id="adv-note"
              value={note}
              onChange={(ev) => setNote(ev.target.value)}
              maxLength={200}
            />
          </div>
          {execMode === "REQUEST_AND_DISBURSE" && !nonOwnerFallbackToPending && (
            <div>
              <Label htmlFor="adv-print-mode">صيغة طباعة سند الصرف بعد الاعتماد</Label>
              <AppSelect
                id="adv-print-mode"
                className={`${selectClsSm} w-full h-9 mt-1`}
                value={printMode}
                onValueChange={(v) => setPrintMode(v as "thermal" | "a4")}
              >
                <option value="thermal">إيصال حراري 80مم (الافتراضي للمنفذ)</option>
                <option value="a4">مستند رسمي A4</option>
              </AppSelect>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            onClick={() => {
              if (effectiveBranchId == null || !canSave) return;
              const immediate = execMode === "REQUEST_AND_DISBURSE";
              grantM.mutate({
                employeeId: Number(employeeId),
                branchId: Number(effectiveBranchId),
                amount: amountValue.toFixed(2),
                installmentsCount,
                note: note.trim() || null,
                clientRequestId: reqIdRef.current,
                ...(immediate
                  ? {
                      disburseImmediately: true,
                      paymentMethod: rail.paymentMethod,
                      cashBucket:
                        rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                      shiftId:
                        rail.paymentMethod === "CASH" &&
                        rail.cashBucket === "DRAWER"
                          ? rail.shiftId
                          : null,
                      referenceNumber:
                        rail.paymentMethod !== "CASH"
                          ? rail.referenceNumber.trim() || null
                          : null,
                      cardLastFour:
                        rail.paymentMethod === "CARD"
                          ? rail.cardLastFour.trim() || null
                          : null,
                    }
                  : {}),
              });
            }}
            disabled={!can("payroll.advanceGrant") || !canSave}
          >
            {grantM.isPending
              ? ACTION_LABELS.saving
              : execMode === "REQUEST_AND_DISBURSE" &&
                  !nonOwnerFallbackToPending
                ? "اعتماد وصرف فوري"
                : "تسجيل الطلب"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
