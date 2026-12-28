import Decimal from "decimal.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { paymentMethodProse } from "@shared/terms";
import {
  EmployeePaymentRailFields,
  createInitialEmployeePaymentRailValue,
  isEmployeePaymentRailValid,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { confirm } from "@/lib/confirm";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc } from "@/lib/trpc";

export interface PayrollPayableItemRow {
  itemId: number;
  employeeId: number;
  employeeName: string;
  branchId: number | null;
  remainingAmount: string;
  preferredPayoutMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null;
}

export interface PayrollPaymentRunTarget {
  id: number;
  period: string;
  branchId?: number | null;
  totalNet: string;
  originalTotalNet?: string;
  employeeCount: number;
  createdBy?: number | null;
  items?: PayrollPayableItemRow[];
}

function roundCash250(amount: string): Decimal {
  return round2(D(amount).div(250).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(250));
}

export function PayrollPaymentDialog({
  open,
  run,
  onClose,
  onPaid,
}: {
  open: boolean;
  run: PayrollPaymentRunTarget | null;
  onClose: () => void;
  onPaid: () => Promise<void> | void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const printVoucher = useSafeHrVoucherPrinter(can);
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const owner = me.data?.isOwner === true;

  const [rail, setRail] = useState<EmployeePaymentRailValue>(() => createInitialEmployeePaymentRailValue(true));
  const [paymentDate, setPaymentDate] = useState("");
  const [printMode, setPrintMode] = useState<"none" | "thermal" | "a4">("thermal");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const clientRequestIdRef = useRef<string>(newClientRequestId());

  const payableItems = useMemo(
    () => (run?.items ?? []).filter((it) => Number.isInteger(it.itemId) && D(it.remainingAmount).gt(0)),
    [run?.items],
  );
  const hasItemSelection = payableItems.length > 0;

  useEffect(() => {
    if (!open || !run) return;
    setSelectedIds(payableItems.map((it) => it.itemId));
    setRail(createInitialEmployeePaymentRailValue(true));
    setPaymentDate("");
    clientRequestIdRef.current = newClientRequestId();
  }, [open, run?.id, payableItems]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedItems = useMemo(
    () => payableItems.filter((it) => selectedSet.has(it.itemId)),
    [payableItems, selectedSet],
  );

  const entitlementTotal = useMemo(() => {
    if (!hasItemSelection) return round2(D(run?.totalNet ?? 0));
    return selectedItems.reduce((sum, it) => round2(sum.plus(D(it.remainingAmount))), D(0));
  }, [hasItemSelection, run?.totalNet, selectedItems]);

  const actualPayoutTotal = useMemo(() => {
    if (entitlementTotal.isZero()) return D(0);
    if (rail.paymentMethod !== "CASH") return entitlementTotal;
    if (!hasItemSelection) return roundCash250(entitlementTotal.toFixed(2));
    return selectedItems.reduce((sum, it) => round2(sum.plus(roundCash250(it.remainingAmount))), D(0));
  }, [entitlementTotal, hasItemSelection, rail.paymentMethod, selectedItems]);

  const roundingDiff = round2(actualPayoutTotal.minus(entitlementTotal));

  const selectedBranches = useMemo(() => {
    const ids = new Set<number>();
    for (const it of selectedItems) {
      if (it.branchId != null && it.branchId > 0) ids.add(Number(it.branchId));
    }
    return Array.from(ids);
  }, [selectedItems]);

  const multiBranchDrawerBlocked =
    rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER" && selectedBranches.length > 1;
  const effectiveBranchId =
    selectedBranches.length === 1
      ? selectedBranches[0]!
      : (run?.branchId ?? (me.data as { branchId?: number | null } | undefined)?.branchId ?? 1);

  const pay = trpc.payroll.pay.useMutation({
    onSuccess: async (res) => {
      clientRequestIdRef.current = newClientRequestId();
      const remainingOpen = (res?.obligations ?? []).filter(
        (o) =>
          o.kind === "SALARY_NET" &&
          Number(o.revisionNo) === Number(res?.revisionNo) &&
          (o.status === "OPEN" || o.status === "PARTIAL") &&
          D(o.remainingAmount).gt(0),
      );
      if (D(run?.totalNet ?? 0).isZero()) {
        notify.ok("أُقفل المسيّر ذو الصافي الصفري بلا إيصال نقدي");
      } else if (remainingOpen.length > 0) {
        notify.ok(`تم صرف دفعة الرواتب المحددة — تبقّى ${remainingOpen.length} موظف بانتظار الصرف`);
      } else {
        notify.ok("تم صرف كامل صافي الرواتب وإغلاق المسيّر");
      }
      onClose();
      await onPaid();
      if (printMode !== "none") {
        const payRes = res as { receiptId?: number | null; receiptIds?: number[] } | undefined;
        const firstReceiptId = payRes?.receiptId ?? payRes?.receiptIds?.[0] ?? null;
        if (firstReceiptId) {
          await printVoucher(firstReceiptId, undefined, printMode);
        }
      }
    },
    onError: (error) => notify.err(error),
  });

  const isZeroNetRun = !hasItemSelection && D(run?.totalNet ?? 0).isZero();
  const railValid = isZeroNetRun || isEmployeePaymentRailValid(rail);
  const selectionValid = !hasItemSelection || selectedItems.length > 0;
  const canSubmit = !!run && owner && selectionValid && railValid && !multiBranchDrawerBlocked && !pay.isPending;

  const selectByPreferred = (targetMethod: "CARD" | "CASH") => {
    const matching = payableItems
      .filter((it) => (targetMethod === "CARD" ? it.preferredPayoutMethod === "CARD" : (it.preferredPayoutMethod ?? "CASH") === "CASH"))
      .map((it) => it.itemId);
    setSelectedIds(matching);
    clientRequestIdRef.current = newClientRequestId();
    if (targetMethod === "CARD") {
      setRail((prev) => ({
        paymentMethod: "CARD",
        cashBucket: null,
        shiftId: null,
        referenceNumber: prev.referenceNumber,
        cardLastFour: prev.cardLastFour,
      }));
    } else {
      setRail((prev) => ({
        paymentMethod: "CASH",
        cashBucket: prev.cashBucket ?? "TREASURY",
        shiftId: prev.cashBucket === "DRAWER" ? prev.shiftId : null,
        referenceNumber: "",
        cardLastFour: "",
      }));
    }
  };

  const toggleItem = (itemId: number, checked: boolean) => {
    clientRequestIdRef.current = newClientRequestId();
    setSelectedIds((prev) => (checked ? (prev.includes(itemId) ? prev : [...prev, itemId]) : prev.filter((id) => id !== itemId)));
  };

  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>صرف صافي مسيّر {run?.period}</DialogTitle></DialogHeader>
        <div className="space-y-3 py-1">
          <div className="rounded-md border bg-muted/30 p-3 text-sm space-y-1.5">
            <div className="flex justify-between gap-3">
              <span className="text-muted-foreground">المتبقي الفعلي من صافي الالتزامات</span>
              <strong className="tabular-nums" dir="ltr">{iqd(run?.totalNet ?? 0)} د.ع</strong>
            </div>
            {run?.originalTotalNet && !D(run.originalTotalNet).eq(D(run.totalNet)) && (
              <div className="flex justify-between gap-3 text-xs text-muted-foreground">
                <span>أصل صافي المسيّر الكامل</span>
                <span className="tabular-nums" dir="ltr">{iqd(run.originalTotalNet)} د.ع</span>
              </div>
            )}
            {hasItemSelection && (
              <>
                <div className="flex justify-between gap-3 border-t pt-1.5 text-xs">
                  <span className="text-muted-foreground">الموظفون المحددون لهذه الدفعة</span>
                  <strong className="tabular-nums">{selectedItems.length} من {payableItems.length} موظف</strong>
                </div>
                <div className="flex justify-between gap-3 text-xs">
                  <span className="text-muted-foreground">إجمالي الاستحقاق المحدد</span>
                  <span className="tabular-nums" dir="ltr">{iqd(entitlementTotal.toFixed(2))} د.ع</span>
                </div>
                <div className="flex justify-between gap-3 text-xs font-semibold text-primary">
                  <span>المبلغ الفعلي للصرف ({rail.paymentMethod === "CASH" ? "مقرب لفئة 250 د.ع" : "مطابق بلا تقريب"})</span>
                  <span className="tabular-nums" dir="ltr">{iqd(actualPayoutTotal.toFixed(2))} د.ع</span>
                </div>
                {rail.paymentMethod === "CASH" && !roundingDiff.isZero() && (
                  <div className="flex justify-between gap-3 text-2xs text-muted-foreground">
                    <span>صافي فرق تقريب النقد</span>
                    <span className="tabular-nums" dir="ltr">{roundingDiff.gt(0) ? "+" : ""}{iqd(roundingDiff.toFixed(2))} د.ع</span>
                  </div>
                )}
              </>
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              المصروف سُجّل عند اعتماد الاستحقاق. يمكنك صرف دفعة البطاقة أولاً ثم دفعة النقد لاحقاً (أو العكس) ويبقى المسيّر معتمداً حتى تسوية آخر التزام.
            </p>
            {isZeroNetRun && (
              <p className="text-xs text-primary">الصافي صفر: سيُقفل المسيّر تدقيقياً بلا إيصال أو حركة خزينة.</p>
            )}
          </div>

          {!owner && (
            <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive" role="alert">
              صرف الرواتب محصور بحساب مالك نشط.
            </p>
          )}

          {hasItemSelection && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <Label className="text-xs font-semibold">الموظفون غير المسددة رواتبهم ({payableItems.length})</Label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => { clientRequestIdRef.current = newClientRequestId(); setSelectedIds(payableItems.map((it) => it.itemId)); }}>
                    تحديد الكل
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => selectByPreferred("CARD")}>
                    تحديد موظفي البطاقة
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => selectByPreferred("CASH")}>
                    تحديد موظفي النقد
                  </Button>
                </div>
              </div>
              <div className="max-h-48 overflow-y-auto rounded-md border divide-y text-xs">
                {payableItems.map((it) => {
                  const checked = selectedSet.has(it.itemId);
                  const pref = it.preferredPayoutMethod ?? "CASH";
                  return (
                    <label key={it.itemId} className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 hover:bg-muted/40">
                      <span className="flex items-center gap-2 min-w-0">
                        <input type="checkbox" checked={checked} onChange={(e) => toggleItem(it.itemId, e.target.checked)} className="size-4 accent-primary" />
                        <span className="font-medium truncate">{it.employeeName}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground shrink-0">{paymentMethodProse(pref)}</span>
                      </span>
                      <span className="font-semibold tabular-nums shrink-0" dir="ltr">{iqd(it.remainingAmount)} د.ع</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {!isZeroNetRun && (
            <EmployeePaymentRailFields
              idPrefix="payroll-pay-rail"
              direction="OUT"
              branchId={effectiveBranchId}
              amount={actualPayoutTotal.toFixed(2)}
              isOwner={owner}
              value={rail}
              onChange={(next) => { clientRequestIdRef.current = newClientRequestId(); setRail(next); }}
              disabled={pay.isPending}
            />
          )}

          {multiBranchDrawerBlocked && (
            <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive" role="alert">
              الموظفون المحددون يتبعون أكثر من فرع؛ استخدم خزينة الفرع أو حدد موظفي فرع واحد للصرف من درج الوردية.
            </p>
          )}

          <div>
            <Label htmlFor="payroll-payment-date">تاريخ الدفع الفعلي</Label>
            <Input id="payroll-payment-date" type="date" value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} dir="ltr" className="mt-1" />
            <p className="mt-1 text-xs text-muted-foreground">اتركه فارغاً لاستعمال تاريخ بغداد اليوم. لا يجوز أن يسبق تاريخ الاستحقاق.</p>
          </div>

          {!isZeroNetRun && (
            <div>
              <Label htmlFor="payroll-print-mode">طباعة سند صرف الدفعة تلقائياً</Label>
              <AppSelect
                id="payroll-print-mode"
                value={printMode}
                onValueChange={(v) => setPrintMode(v as "none" | "thermal" | "a4")}
                className="mt-1 w-full"
              >
                <option value="thermal">إيصال حراري 80مم</option>
                <option value="a4">سند صرف رسمي A4</option>
                <option value="none">بدون طباعة تلقائية</option>
              </AppSelect>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button
            disabled={!can("payroll.pay") || !canSubmit}
            onClick={async () => {
              if (!run) return;
              const targetCount = hasItemSelection ? selectedItems.length : run.employeeCount;
              const approved = await confirm({
                variant: "danger",
                title: `صرف مسيّر ${run.period}`,
                description: isZeroNetRun
                  ? "سيُقفل المسيّر بلا حركة نقدية لأن صافي الالتزامات صفر."
                  : `سيُصرف ${iqd(actualPayoutTotal.toFixed(2))} د.ع وتسوى التزامات ${targetCount} موظف عبر ${paymentMethodProse(rail.paymentMethod)}.`,
                confirmText: "تنفيذ الصرف",
                requireText: "صرف",
              });
              if (!approved) return;
              pay.mutate({
                id: Number(run.id),
                paymentMethod: rail.paymentMethod,
                cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                shiftId: rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER" ? rail.shiftId : null,
                paymentDate: paymentDate || null,
                cardLastFour: rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() || null : null,
                referenceNumber: rail.paymentMethod !== "CASH" ? rail.referenceNumber.trim() || null : null,
                itemIds: hasItemSelection ? selectedIds : undefined,
                clientRequestId: hasItemSelection ? clientRequestIdRef.current : undefined,
              });
            }}
          >
            {pay.isPending ? "جارٍ الصرف…" : "تنفيذ الصرف"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
