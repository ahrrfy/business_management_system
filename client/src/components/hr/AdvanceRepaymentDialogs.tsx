import { useEffect, useMemo, useRef, useState } from "react";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { newClientRequestId } from "@/lib/countQueue";
import { MoneyInput } from "@/components/form/MoneyInput";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { iqd } from "@/lib/hr/ui";
import { D, moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { selectClsSm } from "@/lib/ui/formStyles";
import { employmentStatusLabel } from "@shared/hr";

export type RepaymentAdvanceRow = RouterOutputs["payroll"]["advancesList"][number];
export type RepaymentRequestRow = RouterOutputs["payroll"]["advanceRepaymentRequests"][number];

export interface RepaymentEmployeeBalance {
  employeeId: number;
  employeeName: string;
  branchId: number;
  branchName: string | null;
  employmentStatus: RepaymentAdvanceRow["employmentStatus"];
  remaining: string;
}

export function employeeBranchScopeKey(employeeId: number, branchId: number): string {
  return `${employeeId}:${branchId}`;
}

function baghdadTodayYmd(): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function advanceSourceTypeLabel(sourceType: string): string {
  switch (sourceType) {
    case "SALARY_ADVANCE": return "سلفة راتبية شهرية";
    case "INSTALLMENT_LOAN": return "قرض مقسّط";
    case "OTHER_DEDUCTION": return "استقطاع تشغيلي";
    case "LEGACY_UNCLASSIFIED": return "ذمة تاريخية غير مصنفة";
    default: return sourceType;
  }
}

export function RepaymentEvidenceDialog({
  open,
  mode,
  employees,
  activeAdvances,
  onClose,
  onDone,
}: {
  open: boolean;
  mode: { kind: "REPAYMENT" } | { kind: "RETURN"; request: RepaymentRequestRow } | null;
  employees: RepaymentEmployeeBalance[];
  activeAdvances: RepaymentAdvanceRow[];
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const isOwner = me.data?.isOwner === true;
  const [employeeScopeKey, setEmployeeScopeKey] = useState("");
  const [targetAdvanceIdStr, setTargetAdvanceIdStr] = useState("");
  const [amount, setAmount] = useState("");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() => ({
    ...createInitialEmployeePaymentRailValue(isOwner),
    paymentMethod: "TRANSFER",
    cashBucket: null,
  }));
  const [transactionDate, setTransactionDate] = useState(baghdadTodayYmd());
  const [evidenceNote, setEvidenceNote] = useState("");
  const requestId = useRef(newClientRequestId());

  const returning = mode?.kind === "RETURN";
  const selected = returning
    ? {
        employeeId: Number(mode.request.employeeId),
        employeeName: mode.request.employeeName,
        branchId: Number(mode.request.branchId),
        branchName: null,
        employmentStatus: null,
        remaining: mode.request.amount,
      }
    : employees.find((row) => employeeBranchScopeKey(row.employeeId, row.branchId) === employeeScopeKey);

  const scopedAdvances = useMemo(() => {
    if (!selected || returning) return [];
    return activeAdvances
      .filter(
        (adv) =>
          adv.financiallyDisbursed &&
          adv.status === "ACTIVE" &&
          Number(adv.employeeId) === selected.employeeId &&
          Number(adv.branchId) === selected.branchId &&
          D(adv.remaining).gt(0),
      )
      .sort((a, b) => a.id - b.id);
  }, [activeAdvances, returning, selected]);

  const classifiedAdvances = useMemo(
    () => scopedAdvances.filter((a) => a.sourceType !== "LEGACY_UNCLASSIFIED"),
    [scopedAdvances],
  );
  const classifiedRemaining = useMemo(
    () => round2(classifiedAdvances.reduce((sum, a) => sum.plus(D(a.remaining)), D(0))),
    [classifiedAdvances],
  );

  useEffect(() => {
    if (!selected || returning) return;
    if (classifiedAdvances.length === 0 && scopedAdvances.length === 1) {
      setTargetAdvanceIdStr(String(scopedAdvances[0]!.id));
    }
  }, [classifiedAdvances.length, returning, scopedAdvances, selected]);

  const selectedTargetAdvance = scopedAdvances.find((adv) => String(adv.id) === targetAdvanceIdStr);
  const maxRepayable = useMemo(() => {
    if (returning) return D(mode?.request.amount ?? 0);
    if (!selected) return D(0);
    if (selectedTargetAdvance?.sourceType === "LEGACY_UNCLASSIFIED") {
      return D(selectedTargetAdvance.remaining);
    }
    return classifiedRemaining;
  }, [classifiedRemaining, mode, returning, selected, selectedTargetAdvance]);

  const currentShiftQ = trpc.shifts.current.useQuery(
    { branchId: selected?.branchId ?? 0 },
    {
      enabled:
        can("shifts.current") &&
        open &&
        rail.paymentMethod === "CASH" &&
        rail.cashBucket === "DRAWER" &&
        !!selected?.branchId,
    },
  );
  const effectiveDrawerShiftId =
    rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
      ? (rail.shiftId ?? (currentShiftQ.data?.id ? Number(currentShiftQ.data.id) : null))
      : null;

  const create = trpc.payroll.requestAdvanceRepayment.useMutation({
    onSuccess: async (result) => {
      const autoApproved = (result as { status?: string }).status === "APPROVED" || isOwner;
      notify.ok(
        result.replayed
          ? "الطلب محفوظ سابقاً ولم يتكرر"
          : autoApproved
            ? "تم تسجيل واعتماد قبض السداد وتحديث رصيد السلفة ومسيّر الرواتب فوراً"
            : "تم إنشاء طلب قبض السداد بلا أثر مالي حتى اعتماد مالك مستقل",
      );
      requestId.current = newClientRequestId();
      onClose();
      await onDone();
    },
    onError: (error) => notify.err(error),
  });

  const createReturn = trpc.payroll.requestAdvanceRepaymentReturn.useMutation({
    onSuccess: async (result) => {
      const autoApproved = (result as { status?: string }).status === "APPROVED" || isOwner;
      notify.ok(
        result.replayed
          ? "طلب الإعادة محفوظ سابقاً ولم يتكرر"
          : autoApproved
            ? "تم إنشاء واعتماد إعادة السداد وصرفها فوراً"
            : "تم إنشاء طلب إعادة السداد بانتظار اعتماد وصرف مستقل",
      );
      requestId.current = newClientRequestId();
      onClose();
      await onDone();
    },
    onError: (error) => notify.err(error),
  });

  const effectiveAmount = returning ? mode.request.amount : amount;
  const parsedAmount = moneyInput(effectiveAmount);
  const requiresExplicitTarget = !returning && !!selected && classifiedAdvances.length === 0;
  const targetSelectionValid = returning || !requiresExplicitTarget || !!selectedTargetAdvance;
  const amountValid =
    returning ||
    (!!selected &&
      !/[.,-]$/.test(String(effectiveAmount ?? "").trim()) &&
      parsedAmount.gt(0) &&
      parsedAmount.lte(maxRepayable));
  const railReady =
    isEmployeePaymentRailValid(rail, { requireReferenceForCard: true }) &&
    (rail.paymentMethod !== "CASH" || rail.cashBucket === "TREASURY" || effectiveDrawerShiftId != null);
  const valid =
    !!selected &&
    targetSelectionValid &&
    amountValid &&
    railReady &&
    transactionDate <= baghdadTodayYmd() &&
    evidenceNote.trim().length >= 10;
  const busy = create.isPending || createReturn.isPending;

  const evidence = {
    paymentMethod: rail.paymentMethod,
    cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
    shiftId: rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER" ? effectiveDrawerShiftId : null,
    referenceNumber: rail.paymentMethod === "CASH" ? null : rail.referenceNumber.trim(),
    cardLastFour: rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() : null,
    transactionDate,
    evidenceNote: evidenceNote.trim(),
    clientRequestId: requestId.current,
  };

  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{returning ? "طلب إعادة سداد سابق للموظف" : "تسجيل طلب قبض سداد سلفة أو قرض"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          {!returning && (
            <div>
              <Label htmlFor="advrep-employee">الموظف والفرع ورصيد السلف</Label>
              <AppSelect
                id="advrep-employee"
                value={employeeScopeKey}
                onValueChange={(nextKey) => {
                  requestId.current = newClientRequestId();
                  setEmployeeScopeKey(nextKey);
                  setTargetAdvanceIdStr("");
                  setAmount("");
                  setRail((prev) => ({ ...prev, shiftId: null }));
                }}
                className={`${selectClsSm} w-full h-9`}
              >
                <option value="">اختر موظفاً وفرعاً…</option>
                {employees.map((emp) => (
                  <option key={employeeBranchScopeKey(emp.employeeId, emp.branchId)} value={employeeBranchScopeKey(emp.employeeId, emp.branchId)}>
                    {emp.employeeName} — {emp.branchName ?? `فرع #${emp.branchId}`} — {emp.employmentStatus ? employmentStatusLabel(emp.employmentStatus) : "—"} — {iqd(emp.remaining)} د.ع
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          {!returning && selected && (
            <div>
              <Label htmlFor="advrep-target">السلفة أو القرض المستهدف</Label>
              <AppSelect
                id="advrep-target"
                value={targetAdvanceIdStr}
                onValueChange={(val) => {
                  requestId.current = newClientRequestId();
                  setTargetAdvanceIdStr(val);
                }}
                className={`${selectClsSm} w-full h-9`}
              >
                {classifiedAdvances.length > 0 ? (
                  <option value="">توزيع تلقائي بالأقدمية (المصنّفة فقط — {iqd(classifiedRemaining.toFixed(2))} د.ع)</option>
                ) : (
                  <option value="">اختر السجل التاريخي المراد تسويته…</option>
                )}
                {scopedAdvances.map((adv) => (
                  <option key={adv.id} value={String(adv.id)}>
                    #{adv.id} — {advanceSourceTypeLabel(adv.sourceType)} — متبقٍ {iqd(adv.remaining)} د.ع
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          {returning && (
            <div className="rounded-md border p-3 text-sm">
              <div className="font-medium">{mode.request.employeeName || `موظف #${mode.request.employeeId}`}</div>
              <div className="text-muted-foreground">إعادة كاملة للطلب الأصلي #{mode.request.id} بمبلغ <b dir="ltr">{iqd(mode.request.amount)} د.ع</b>.</div>
            </div>
          )}

          {!returning && (
            <div>
              <Label htmlFor="advrep-amount">المبلغ (د.ع)</Label>
              <MoneyInput id="advrep-amount" value={amount} onChange={setAmount} decimals={2} placeholder="0" ariaLabel="مبلغ سداد السلفة" />
              <p className="mt-1 text-xs text-muted-foreground">الحد الأقصى المتاح للتخصيص المختار: {iqd(maxRepayable.toFixed(2))} د.ع.</p>
            </div>
          )}

          <EmployeePaymentRailFields
            idPrefix="advrep"
            direction={returning ? "OUT" : "IN"}
            branchId={selected?.branchId ?? null}
            amount={effectiveAmount}
            isOwner={isOwner}
            requireReferenceForCard={true}
            value={rail}
            onChange={(nextRail) => {
              requestId.current = newClientRequestId();
              setRail(nextRail);
            }}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="advrep-date">تاريخ الحركة الفعلي</Label>
              <Input id="advrep-date" type="date" value={transactionDate} max={baghdadTodayYmd()} onChange={(e) => setTransactionDate(e.target.value)} dir="ltr" />
            </div>
            <div>
              <Label htmlFor="advrep-note">وصف دليل الحركة (10 أحرف على الأقل)</Label>
              <Input id="advrep-note" value={evidenceNote} onChange={(e) => setEvidenceNote(e.target.value)} minLength={10} maxLength={500} placeholder="مثال: إشعار تحويل مصرفي مطابق ومراجع" />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button
            disabled={!can(returning ? "payroll.requestAdvanceRepaymentReturn" : "payroll.requestAdvanceRepayment") || !valid || busy}
            onClick={() => {
              if (!selected || !mode) return;
              if (mode.kind === "RETURN") createReturn.mutate({ originalRequestId: Number(mode.request.id), ...evidence });
              else create.mutate({
                employeeId: selected.employeeId,
                branchId: selected.branchId,
                targetAdvanceId: selectedTargetAdvance ? Number(selectedTargetAdvance.id) : null,
                amount: round2(moneyInput(effectiveAmount)).toFixed(2),
                ...evidence,
              });
            }}
          >
            {busy ? "جارٍ الحفظ…" : returning ? "إنشاء طلب الإعادة" : "إنشاء طلب القبض"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
