import { useEffect, useRef, useState } from "react";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { ACTION_LABELS } from "@shared/actionLabels";
import { MoneyInput } from "@/components/form/MoneyInput";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeeCashBucket,
  type EmployeePaymentMethod,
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
import { Textarea } from "@/components/ui/textarea";
import { fmt, moneyInput } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type SpotBonusRow = RouterOutputs["hrEnterprise"]["spotBonuses"]["list"][number];

function initialRailForPay(
  target: SpotBonusRow | null,
  isOwner: boolean,
): EmployeePaymentRailValue {
  if (!target?.paymentMethod) {
    return createInitialEmployeePaymentRailValue(isOwner);
  }
  const method = target.paymentMethod as EmployeePaymentMethod;
  if (method === "CASH") {
    const bucket: EmployeeCashBucket =
      target.cashBucket === "TREASURY" || target.cashBucket === "DRAWER"
        ? target.cashBucket
        : isOwner
          ? "TREASURY"
          : "DRAWER";
    return {
      paymentMethod: "CASH",
      cashBucket: bucket,
      shiftId: bucket === "DRAWER" && target.shiftId ? Number(target.shiftId) : null,
      referenceNumber: "",
      cardLastFour: "",
    };
  }
  return {
    paymentMethod: method,
    cashBucket: null,
    shiftId: null,
    referenceNumber: target.referenceNumber ?? "",
    cardLastFour: method === "CARD" ? (target.cardLastFour ?? "") : "",
  };
}

export function SpotBonusGrantAndPayDialog({
  mode,
  open,
  employeeId,
  branchId,
  target,
  isOwner,
  can,
  onClose,
  onCompleted,
}: {
  mode: "create" | "pay";
  open: boolean;
  employeeId: number;
  branchId?: number | null;
  target?: SpotBonusRow | null;
  isOwner: boolean;
  can: (path: string) => boolean;
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [decisionNumber, setDecisionNumber] = useState("");
  const [disbursementType, setDisbursementType] = useState<
    "PAYROLL_ADDITION" | "CASH_TREASURY"
  >("PAYROLL_ADDITION");
  const [printMode, setPrintMode] = useState<"thermal" | "a4">("thermal");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const reqIdRef = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    if (!open) return;
    reqIdRef.current = crypto.randomUUID();
    if (mode === "pay" && target) {
      setRail(initialRailForPay(target, isOwner));
    } else {
      setAmount("");
      setReason("");
      setDecisionNumber("");
      setDisbursementType("PAYROLL_ADDITION");
      setRail(createInitialEmployeePaymentRailValue(isOwner));
    }
  }, [open, mode, target, isOwner]);

  const printVoucher = useSafeHrVoucherPrinter(can);
  const createMut = trpc.hrEnterprise.spotBonuses.create.useMutation({
    onSuccess: async (res) => {
      const result = res as {
        status?: string;
        queuedForOwner?: boolean;
        receiptId?: number | null;
      };
      if (result.status === "PAID") {
        notify.ok("تم صرف المكافأة الفورية وإنشاء سند الصرف والقيد المحاسبي");
      } else if (result.queuedForOwner) {
        notify.ok("تم اعتماد المكافأة الفورية وتوجيهها لصرف المالك");
      } else if (disbursementType === "PAYROLL_ADDITION") {
        notify.ok("تم اعتماد المكافأة الفورية وإدراجها لمسيّر الرواتب");
      } else {
        notify.ok("تم تسجيل المكافأة الفورية بنجاح");
      }
      await onCompleted();
      onClose();
      if (result.status === "PAID" && result.receiptId) {
        await printVoucher(result.receiptId, undefined, printMode);
      }
    },
    onError: (err) => notify.err(err),
  });

  const payMut = trpc.hrEnterprise.spotBonuses.payCash.useMutation({
    onSuccess: async (res) => {
      notify.ok("تم صرف المكافأة الفورية وإنشاء سند الصرف والقيد المحاسبي");
      await onCompleted();
      onClose();
      const rid = (res as { receiptId?: number | null })?.receiptId;
      if (rid) await printVoucher(rid, undefined, printMode);
    },
    onError: (err) => notify.err(err),
  });

  const isPayMode = mode === "pay";
  const effectiveBranchId = isPayMode
    ? (target?.branchId ?? branchId ?? null)
    : (branchId ?? null);
  const effectiveAmount = isPayMode ? String(target?.amount ?? 0) : amount;
  const railValid = isEmployeePaymentRailValid(rail);
  const nonOwnerQueuesForOwner =
    !isOwner &&
    !(rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER");

  const canSubmit = isPayMode
    ? Boolean(target) &&
      can("hrEnterprise.spotBonuses.payCash") &&
      railValid &&
      !payMut.isPending
    : can("hrEnterprise.spotBonuses.create") &&
      Boolean(amount.trim()) &&
      moneyInput(amount).gt(0) &&
      Boolean(reason.trim()) &&
      (disbursementType === "PAYROLL_ADDITION" || railValid) &&
      !createMut.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    if (isPayMode) {
      if (!target) return;
      payMut.mutate({
        id: Number(target.id),
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
        shiftId:
          rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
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
        clientRequestId: reqIdRef.current,
      });
      return;
    }

    createMut.mutate({
      employeeId,
      amount,
      reason: reason.trim(),
      decisionNumber: decisionNumber.trim() || undefined,
      disbursementType,
      ...(disbursementType === "PAYROLL_ADDITION"
        ? { autoApprove: true }
        : {
            executeNow: true,
            paymentMethod: rail.paymentMethod,
            cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
            shiftId:
              rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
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
            clientRequestId: reqIdRef.current,
          }),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              {isPayMode
                ? `صرف مكافأة معتمدة #${target?.id ?? ""}`
                : "منح مكافأة فورية استثنائية"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            {isPayMode && target ? (
              <div className="rounded border bg-muted/40 p-2.5 text-xs space-y-1">
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">مبلغ المكافأة:</span>
                  <strong dir="ltr" className="tabular-nums">
                    {fmt(target.amount ?? 0)} د.ع
                  </strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">السبب:</span>
                  <span>{target.reason}</span>
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="bonus-amt">مبلغ المكافأة (د.ع)</Label>
                  <MoneyInput
                    id="bonus-amt"
                    placeholder="150,000"
                    value={amount}
                    onChange={(next) => {
                      reqIdRef.current = crypto.randomUUID();
                      setAmount(next);
                    }}
                    decimals={0}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="bonus-disb">قناة التنفيذ</Label>
                  <AppSelect
                    id="bonus-disb"
                    value={disbursementType}
                    onValueChange={(v) => {
                      reqIdRef.current = crypto.randomUUID();
                      setDisbursementType(
                        v as "PAYROLL_ADDITION" | "CASH_TREASURY",
                      );
                    }}
                  >
                    <option value="PAYROLL_ADDITION">
                      إضافة لبند مكافآت مسير الرواتب الشهري (اعتماد فوري)
                    </option>
                    <option value="CASH_TREASURY">
                      صرف مالي مباشر (نقد / بطاقة / تحويل / محفظة)
                    </option>
                  </AppSelect>
                </div>
              </>
            )}

            {(isPayMode || disbursementType === "CASH_TREASURY") && (
              <>
                <EmployeePaymentRailFields
                  idPrefix={isPayMode ? "bonus-pay" : "bonus-grant"}
                  direction="OUT"
                  branchId={effectiveBranchId}
                  amount={effectiveAmount}
                  isOwner={isOwner}
                  value={rail}
                  onChange={(nextRail) => {
                    reqIdRef.current = crypto.randomUUID();
                    setRail(nextRail);
                  }}
                />
                {!isPayMode && nonOwnerQueuesForOwner && (
                  <p
                    role="status"
                    className="rounded border bg-muted/40 p-2 text-xs text-muted-foreground"
                  >
                    الصرف المباشر لغير المالك متاح نقداً من درج ورديتك المفتوحة؛
                    القنوات الأخرى تُعتمد وتُوجَّه لصرف المالك بضغطة واحدة دون
                    إنشاء سند معلّق.
                  </p>
                )}
                {(isPayMode || !nonOwnerQueuesForOwner) && (
                  <div className="space-y-1.5">
                    <Label htmlFor="bonus-print-mode">صيغة طباعة سند الصرف</Label>
                    <AppSelect
                      id="bonus-print-mode"
                      value={printMode}
                      onValueChange={(v) => setPrintMode(v as "thermal" | "a4")}
                    >
                      <option value="thermal">إيصال حراري 80مم</option>
                      <option value="a4">سند رسمي A4</option>
                    </AppSelect>
                  </div>
                )}
              </>
            )}

            {!isPayMode && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="bonus-dec">
                    رقم كتاب الشكر والتقدير / القرار
                  </Label>
                  <Input
                    id="bonus-dec"
                    placeholder="مثال: APP-2026-11"
                    value={decisionNumber}
                    onChange={(e) => setDecisionNumber(e.target.value)}
                    dir="ltr"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="bonus-rsn">سبب الاستحقاق والإنجاز</Label>
                  <Textarea
                    id="bonus-rsn"
                    placeholder="جهود استثنائية في إتمام الجرد، تحقيق مستهدف قياسي..."
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    rows={2}
                    required
                  />
                </div>
              </>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {ACTION_LABELS.cancel}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {createMut.isPending || payMut.isPending
                ? ACTION_LABELS.saving
                : isPayMode
                  ? "تنفيذ الصرف"
                  : disbursementType === "PAYROLL_ADDITION"
                    ? "اعتماد وإدراج للمسيّر"
                    : nonOwnerQueuesForOwner
                      ? "اعتماد وتوجيه للمالك"
                      : "اعتماد وصرف فوري"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
