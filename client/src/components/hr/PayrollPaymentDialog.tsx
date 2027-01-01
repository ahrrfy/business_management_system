import Decimal from "decimal.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { paymentMethodProse } from "@shared/terms";
import {
  BranchTreasuryReadinessTable,
  evaluateBranchTreasuryReadiness,
  type BranchTreasuryRequirement,
} from "@/components/hr/BranchTreasuryReadinessTable";
import {
  EmployeePaymentRailFields,
  createInitialEmployeePaymentRailValue,
  isEmployeePaymentRailValid,
  type EmployeeLiveCashState,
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
import {
  printPayrollBatchDisbursement,
  type PayrollBatchPrintRow,
} from "@/lib/printing/payrollBatchPrint";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { trpc } from "@/lib/trpc";

export interface PayrollPayableItemRow {
  itemId: number;
  employeeId: number;
  employeeName: string;
  branchId: number | null;
  branchName?: string | null;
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

function formatRemainingCell(amount: string): string {
  const val = round2(D(amount));
  if (val.gt(0) && val.lt(1)) {
    return `${val.toFixed(2)} د.ع`;
  }
  return `${iqd(val.toFixed(2))} د.ع`;
}

const EMPTY_LIVE_CASH_STATE: EmployeeLiveCashState = {
  insufficient: false,
  isLoading: false,
  available: null,
  after: null,
  deficit: null,
};

function resolveEffectiveBranchId(input: {
  fundingMode: "PER_BRANCH" | "CENTRALIZED";
  centralBranchId: number | null;
  selectedCashBranches: readonly number[];
  runBranchId: number | null | undefined;
  userBranchId: number | null | undefined;
}): number {
  if (input.fundingMode === "CENTRALIZED") {
    return input.centralBranchId ?? input.runBranchId ?? 1;
  }
  if (input.selectedCashBranches.length === 1) {
    return input.selectedCashBranches[0]!;
  }
  return input.runBranchId ?? input.userBranchId ?? 1;
}

interface BatchPaymentSnapshot {
  eventId?: number | null;
  active?: boolean;
  employeeId: number | null;
  receiptId: number | null;
  amount: string;
  entitlementSettled: string | null;
  paymentDate?: string | Date | null;
  employeeBranchId?: number | null;
}

function matchBatchPaymentSnapshots(input: {
  eventIds: readonly number[];
  receiptIds: readonly number[];
  paidEmployeeIds: readonly number[];
  snapshots: readonly BatchPaymentSnapshot[];
}): BatchPaymentSnapshot[] {
  if (input.eventIds.length > 0) {
    const paidEventSet = new Set(input.eventIds.map(Number));
    const byEvent = input.snapshots.filter(
      (s) => s.eventId != null && paidEventSet.has(Number(s.eventId)),
    );
    if (byEvent.length > 0) return byEvent;
  }
  const paidReceiptSet = new Set(input.receiptIds.map(Number));
  const paidEmployeeSet = new Set(input.paidEmployeeIds.map(Number));
  return input.snapshots.filter(
    (s) =>
      (s.receiptId != null && paidReceiptSet.has(Number(s.receiptId))) ||
      (s.receiptId == null &&
        s.active !== false &&
        s.employeeId != null &&
        paidEmployeeSet.has(Number(s.employeeId))),
  );
}

function buildBatchPrintRows(input: {
  eventIds: readonly number[];
  receiptIds: readonly number[];
  paidEmployeeIds: readonly number[];
  snapshots: readonly BatchPaymentSnapshot[];
  selectedItems: readonly PayrollPayableItemRow[];
  branchMap: ReadonlyMap<number, string>;
  method: string;
}): PayrollBatchPrintRow[] {
  const empNameById = new Map(input.selectedItems.map((it) => [it.employeeId, it.employeeName]));
  const empBranchById = new Map(
    input.selectedItems.map((it) => [
      it.employeeId,
      it.branchName || (it.branchId ? (input.branchMap.get(it.branchId) ?? `فرع #${it.branchId}`) : "عام"),
    ]),
  );
  const matched = matchBatchPaymentSnapshots({
    eventIds: input.eventIds,
    receiptIds: input.receiptIds,
    paidEmployeeIds: input.paidEmployeeIds,
    snapshots: input.snapshots,
  });
  if (matched.length > 0) {
    return matched.map((s) => {
      const eid = s.employeeId ?? 0;
      const bId = s.employeeBranchId ?? null;
      return {
        employeeName: empNameById.get(eid) ?? `موظف #${eid}`,
        branchName:
          empBranchById.get(eid) ??
          (bId != null ? (input.branchMap.get(bId) ?? `فرع #${bId}`) : "عام"),
        receiptId: s.receiptId,
        entitlementAmount: s.entitlementSettled ?? s.amount,
        actualPayout: s.amount,
      };
    });
  }
  return input.selectedItems.map((it, idx) => ({
    employeeName: it.employeeName,
    branchName:
      it.branchName || (it.branchId ? (input.branchMap.get(it.branchId) ?? `فرع #${it.branchId}`) : "عام"),
    receiptId: input.receiptIds[idx] ?? null,
    entitlementAmount: it.remainingAmount,
    actualPayout:
      input.method === "CASH"
        ? roundCash250(it.remainingAmount).toFixed(2)
        : round2(D(it.remainingAmount)).toFixed(2),
  }));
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
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const owner = me.data?.isOwner === true;

  const branchesQ = trpc.branches?.list?.useQuery
    ? trpc.branches.list.useQuery(undefined, { enabled: open && can("branches.list") })
    : { data: [] as Array<{ id: number; name: string }>, isLoading: false };

  const activeBranches = useMemo(
    () => (branchesQ.data ?? []).map((b) => ({ id: Number(b.id), name: String(b.name) })),
    [branchesQ.data],
  );
  const branchMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const b of activeBranches) map.set(b.id, b.name);
    for (const it of run?.items ?? []) {
      if (it.branchId != null && it.branchName && !map.has(Number(it.branchId))) {
        map.set(Number(it.branchId), it.branchName);
      }
    }
    return map;
  }, [activeBranches, run?.items]);

  const printVoucher = useSafeHrVoucherPrinter(can, branchMap);

  const [rail, setRail] = useState<EmployeePaymentRailValue>(() => createInitialEmployeePaymentRailValue(true));
  const [fundingMode, setFundingMode] = useState<"PER_BRANCH" | "CENTRALIZED">("PER_BRANCH");
  const [centralBranchId, setCentralBranchId] = useState<string>("");
  const [paymentDate, setPaymentDate] = useState("");
  const [printMode, setPrintMode] = useState<"none" | "thermal" | "a4">("thermal");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [singleRailCashState, setSingleRailCashState] = useState<EmployeeLiveCashState>(
    EMPTY_LIVE_CASH_STATE,
  );
  const clientRequestIdRef = useRef<string>(newClientRequestId());

  const payableItems = useMemo(
    () => (run?.items ?? []).filter((it) => Number.isInteger(it.itemId) && D(it.remainingAmount).gt(0)),
    [run?.items],
  );
  const hasItemSelection = payableItems.length > 0;

  const initRef = useRef({
    payableItems,
    defaultBranchId: run?.branchId ?? null,
    userBranchId: (me.data as { branchId?: number | null } | undefined)?.branchId ?? null,
    firstActiveBranchId: activeBranches[0]?.id ?? null,
  });
  initRef.current = {
    payableItems,
    defaultBranchId: run?.branchId ?? null,
    userBranchId: (me.data as { branchId?: number | null } | undefined)?.branchId ?? null,
    firstActiveBranchId: activeBranches[0]?.id ?? null,
  };

  const runId = run?.id ?? null;
  useEffect(() => {
    if (!open || runId == null) return;
    const ctx = initRef.current;
    setSelectedIds(ctx.payableItems.map((it) => it.itemId));
    setRail(createInitialEmployeePaymentRailValue(true));
    setFundingMode("PER_BRANCH");
    const defaultCentral = ctx.defaultBranchId ?? ctx.userBranchId ?? ctx.firstActiveBranchId ?? null;
    setCentralBranchId(defaultCentral != null ? String(defaultCentral) : "");
    setPaymentDate("");
    setSingleRailCashState(EMPTY_LIVE_CASH_STATE);
    clientRequestIdRef.current = newClientRequestId();
  }, [open, runId]);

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

  const allRunBranches = useMemo(() => {
    const counts = new Map<number, { branchId: number; branchName: string; count: number }>();
    for (const it of payableItems) {
      const bid = it.branchId != null && it.branchId > 0 ? Number(it.branchId) : 0;
      if (bid <= 0) continue;
      const cur = counts.get(bid) ?? {
        branchId: bid,
        branchName: it.branchName || branchMap.get(bid) || `فرع #${bid}`,
        count: 0,
      };
      cur.count += 1;
      counts.set(bid, cur);
    }
    return Array.from(counts.values()).sort((a, b) => a.branchId - b.branchId);
  }, [payableItems, branchMap]);

  const perBranchRequirements = useMemo<BranchTreasuryRequirement[]>(() => {
    const grouped = new Map<number, { branchId: number; branchName: string; count: number; required: Decimal }>();
    for (const it of selectedItems) {
      const bid = it.branchId != null && it.branchId > 0 ? Number(it.branchId) : 0;
      if (bid <= 0) continue;
      const payout = rail.paymentMethod === "CASH" ? roundCash250(it.remainingAmount) : round2(D(it.remainingAmount));
      if (!payout.gt(0)) continue;
      const cur = grouped.get(bid) ?? {
        branchId: bid,
        branchName: it.branchName || branchMap.get(bid) || `فرع #${bid}`,
        count: 0,
        required: D(0),
      };
      cur.count += 1;
      cur.required = round2(cur.required.plus(payout));
      grouped.set(bid, cur);
    }
    return Array.from(grouped.values())
      .sort((a, b) => a.branchId - b.branchId)
      .map((g) => ({
        branchId: g.branchId,
        branchName: g.branchName,
        count: g.count,
        requiredAmount: g.required.toFixed(2),
      }));
  }, [selectedItems, rail.paymentMethod, branchMap]);

  const selectedCashBranches = useMemo(
    () => perBranchRequirements.map((r) => r.branchId),
    [perBranchRequirements],
  );

  const isZeroNetRun = !hasItemSelection && D(run?.totalNet ?? 0).isZero();
  const isCash = rail.paymentMethod === "CASH";
  const isTreasuryCash = isCash && (rail.cashBucket ?? "TREASURY") === "TREASURY";
  const isDrawerCash = isCash && rail.cashBucket === "DRAWER";
  const showFundingModeControl =
    owner && !isZeroNetRun && (activeBranches.length > 1 || allRunBranches.length > 1);

  const allTreasuryQ = trpc.treasury?.getDashboard?.useQuery
    ? trpc.treasury.getDashboard.useQuery(
        {},
        {
          enabled:
            open &&
            owner &&
            !isZeroNetRun &&
            isTreasuryCash &&
            can("treasury.getDashboard"),
        },
      )
    : { data: undefined, isLoading: false };

  const treasuryBalances = allTreasuryQ.data?.hideTreasury
    ? undefined
    : allTreasuryQ.data?.treasuryBalances;

  const treasuryBalanceByBranch = useMemo(() => {
    const map = new Map<number, string>();
    for (const row of treasuryBalances ?? []) {
      map.set(Number(row.branchId), row.balance);
    }
    return map;
  }, [treasuryBalances]);

  const perBranchReadiness = useMemo(
    () =>
      evaluateBranchTreasuryReadiness(perBranchRequirements, treasuryBalances, {
        totalRequiredOverride: actualPayoutTotal.toFixed(2),
      }),
    [perBranchRequirements, treasuryBalances, actualPayoutTotal],
  );

  const parsedCentralBranchId = centralBranchId ? Number(centralBranchId) : null;
  const resolvedCentralBranchId =
    fundingMode === "CENTRALIZED" && parsedCentralBranchId != null && parsedCentralBranchId > 0
      ? parsedCentralBranchId
      : null;

  useEffect(() => {
    if (!open || fundingMode !== "CENTRALIZED") return;
    if (resolvedCentralBranchId != null) return;
    const fallback =
      perBranchReadiness.bestCentralBranch?.branchId ??
      activeBranches[0]?.id ??
      run?.branchId ??
      null;
    if (fallback != null) setCentralBranchId(String(fallback));
  }, [
    open,
    fundingMode,
    resolvedCentralBranchId,
    perBranchReadiness.bestCentralBranch?.branchId,
    activeBranches,
    run?.branchId,
  ]);

  const usesPerBranchTreasuryReadiness =
    !isZeroNetRun &&
    isTreasuryCash &&
    fundingMode === "PER_BRANCH" &&
    hasItemSelection;
  const showPerBranchReadinessTable =
    usesPerBranchTreasuryReadiness && perBranchRequirements.length > 0;

  const multiBranchDrawerBlocked =
    isDrawerCash && fundingMode === "PER_BRANCH" && selectedCashBranches.length > 1;

  const effectiveBranchId = resolveEffectiveBranchId({
    fundingMode,
    centralBranchId: resolvedCentralBranchId,
    selectedCashBranches,
    runBranchId: run?.branchId,
    userBranchId: (me.data as { branchId?: number | null } | undefined)?.branchId,
  });

  const centralBranchMissing = fundingMode === "CENTRALIZED" && resolvedCentralBranchId == null;
  const perBranchTreasuryBlocked =
    isTreasuryCash &&
    fundingMode === "PER_BRANCH" &&
    (perBranchReadiness.blocked || (showPerBranchReadinessTable && allTreasuryQ.isLoading));
  const singleSourceCashBlocked =
    isCash &&
    !usesPerBranchTreasuryReadiness &&
    (singleRailCashState.insufficient || singleRailCashState.isLoading);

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
      const payRes = res as {
        replayed?: boolean;
        paidReceiptIds?: number[];
        paidEventIds?: number[];
        paidEmployeeIds?: number[];
        receiptId?: number | null;
        receiptIds?: number[];
        employeePaymentSnapshots?: BatchPaymentSnapshot[];
      } | undefined;
      const receiptIds =
        payRes?.paidReceiptIds ??
        payRes?.receiptIds ??
        (payRes?.receiptId ? [payRes.receiptId] : []);
      const paidEventIds = payRes?.paidEventIds ?? [];
      const paidEmployeeIds = payRes?.paidEmployeeIds ?? [];
      const snapshotPeriod = run?.period ?? "";
      const snapshotRunId = Number(run?.id ?? 0);
      const snapshotSelectedItems = selectedItems.slice();
      const snapshotMethod = rail.paymentMethod;
      const snapshotBucket = rail.paymentMethod === "CASH" ? rail.cashBucket : null;
      const snapshotPayingBranchName =
        resolvedCentralBranchId != null
          ? (branchMap.get(resolvedCentralBranchId) ?? `فرع #${resolvedCentralBranchId}`)
          : null;
      const baghdadTodayYmd = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Baghdad" });
      const snapshotDate = paymentDate || baghdadTodayYmd;
      const snapshotActorName = me.data?.name ?? null;
      onClose();
      await onPaid();
      if (!payRes?.replayed && printMode !== "none") {
        const snapshots = payRes?.employeePaymentSnapshots ?? [];
        const matchedSnapshots = matchBatchPaymentSnapshots({
          eventIds: paidEventIds,
          receiptIds,
          paidEmployeeIds,
          snapshots,
        });
        const settlementCount = Math.max(
          paidEventIds.length,
          matchedSnapshots.length,
          receiptIds.length,
        );
        if (receiptIds.length === 1 && settlementCount <= 1) {
          await printVoucher(receiptIds[0], undefined, printMode);
        } else if (settlementCount > 0) {
          const firstBatchSnap = matchedSnapshots[0];
          const resolvedBatchDate =
            firstBatchSnap?.paymentDate != null
              ? new Date(firstBatchSnap.paymentDate).toISOString().slice(0, 10)
              : snapshotDate;
          await printPayrollBatchDisbursement(
            {
              runId: snapshotRunId,
              period: snapshotPeriod,
              paymentDate: resolvedBatchDate,
              paymentMethod: snapshotMethod,
              cashBucket: snapshotBucket,
              payingBranchName: snapshotPayingBranchName,
              actorName: snapshotActorName,
              rows: buildBatchPrintRows({
                eventIds: paidEventIds,
                receiptIds,
                paidEmployeeIds,
                snapshots,
                selectedItems: snapshotSelectedItems,
                branchMap,
                method: snapshotMethod,
              }),
            },
            printMode,
          );
        }
      }
    },
    onError: (error) => notify.err(error),
  });

  const railValid = isZeroNetRun || isEmployeePaymentRailValid(rail);
  const selectionValid = !hasItemSelection || selectedItems.length > 0;
  const canSubmit =
    !!run &&
    owner &&
    selectionValid &&
    railValid &&
    !centralBranchMissing &&
    !multiBranchDrawerBlocked &&
    !perBranchTreasuryBlocked &&
    !singleSourceCashBlocked &&
    !pay.isPending;

  const selectByPreferred = (targetMethod: "CARD" | "CASH") => {
    const matching = payableItems
      .filter((it) =>
        targetMethod === "CARD"
          ? it.preferredPayoutMethod === "CARD"
          : (it.preferredPayoutMethod ?? "CASH") === "CASH",
      )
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

  const selectByBranch = (targetBranchId: number) => {
    clientRequestIdRef.current = newClientRequestId();
    setSelectedIds(
      payableItems
        .filter((it) => it.branchId != null && Number(it.branchId) === targetBranchId)
        .map((it) => it.itemId),
    );
  };

  const selectFundedBranchesOnly = (fundedBranchIds: number[]) => {
    const allowed = new Set(fundedBranchIds);
    clientRequestIdRef.current = newClientRequestId();
    setSelectedIds(
      payableItems
        .filter((it) => {
          if (it.branchId != null && allowed.has(Number(it.branchId))) return true;
          return isCash && roundCash250(it.remainingAmount).isZero();
        })
        .map((it) => it.itemId),
    );
  };

  const toggleItem = (itemId: number, checked: boolean) => {
    clientRequestIdRef.current = newClientRequestId();
    setSelectedIds((prev) =>
      checked ? (prev.includes(itemId) ? prev : [...prev, itemId]) : prev.filter((id) => id !== itemId),
    );
  };

  const centralBranchLabel =
    resolvedCentralBranchId != null
      ? (branchMap.get(resolvedCentralBranchId) ?? `فرع #${resolvedCentralBranchId}`)
      : null;

  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>صرف صافي مسيّر {run?.period}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="rounded-md border bg-muted/30 p-3 text-sm space-y-1.5">
            <div className="flex justify-between gap-3">
              <span className="text-muted-foreground">المتبقي الفعلي من صافي الالتزامات</span>
              <strong className="tabular-nums" dir="ltr">
                {iqd(run?.totalNet ?? 0)} د.ع
              </strong>
            </div>
            {run?.originalTotalNet && !D(run.originalTotalNet).eq(D(run.totalNet)) && (
              <div className="flex justify-between gap-3 text-xs text-muted-foreground">
                <span>أصل صافي المسيّر الكامل</span>
                <span className="tabular-nums" dir="ltr">
                  {iqd(run.originalTotalNet)} د.ع
                </span>
              </div>
            )}
            {hasItemSelection && (
              <>
                <div className="flex justify-between gap-3 border-t pt-1.5 text-xs">
                  <span className="text-muted-foreground">الموظفون المحددون لهذه الدفعة</span>
                  <strong className="tabular-nums">
                    {selectedItems.length} من {payableItems.length} موظف
                  </strong>
                </div>
                <div className="flex justify-between gap-3 text-xs">
                  <span className="text-muted-foreground">إجمالي الاستحقاق المحدد</span>
                  <span className="tabular-nums" dir="ltr">
                    {iqd(entitlementTotal.toFixed(2))} د.ع
                  </span>
                </div>
                <div className="flex justify-between gap-3 text-xs font-semibold text-primary">
                  <span>
                    المبلغ الفعلي للصرف ({rail.paymentMethod === "CASH" ? "مقرب لفئة 250 د.ع" : "مطابق بلا تقريب"})
                  </span>
                  <span className="tabular-nums" dir="ltr">
                    {iqd(actualPayoutTotal.toFixed(2))} د.ع
                  </span>
                </div>
                {rail.paymentMethod === "CASH" && !roundingDiff.isZero() && (
                  <div className="flex justify-between gap-3 text-2xs text-muted-foreground">
                    <span>صافي فرق تقريب النقد</span>
                    <span className="tabular-nums" dir="ltr">
                      {roundingDiff.gt(0) ? "+" : ""}
                      {iqd(roundingDiff.toFixed(2))} د.ع
                    </span>
                  </div>
                )}
              </>
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              المصروف سُجّل عند اعتماد الاستحقاق. يمكنك صرف دفعة البطاقة أولاً ثم دفعة النقد لاحقاً (أو العكس) ويبقى المسيّر معتمداً حتى تسوية آخر التزام.
            </p>
            {isZeroNetRun && (
              <p className="text-xs text-primary">
                الصافي صفر: سيُقفل المسيّر تدقيقياً بلا إيصال أو حركة خزينة.
              </p>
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
                <Label className="text-xs font-semibold">
                  الموظفون غير المسددة رواتبهم ({payableItems.length})
                </Label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      clientRequestIdRef.current = newClientRequestId();
                      setSelectedIds(payableItems.map((it) => it.itemId));
                    }}
                  >
                    تحديد الكل
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => selectByPreferred("CARD")}
                  >
                    تحديد موظفي البطاقة
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => selectByPreferred("CASH")}
                  >
                    تحديد موظفي النقد
                  </Button>
                  {allRunBranches.length > 1 &&
                    allRunBranches.map((b) => (
                      <Button
                        key={b.branchId}
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        onClick={() => selectByBranch(b.branchId)}
                      >
                        {b.branchName} ({b.count})
                      </Button>
                    ))}
                </div>
              </div>
              <div className="max-h-48 overflow-y-auto rounded-md border divide-y text-xs">
                {payableItems.map((it) => {
                  const checked = selectedSet.has(it.itemId);
                  const pref = it.preferredPayoutMethod ?? "CASH";
                  const rowBranchName =
                    it.branchName || (it.branchId ? branchMap.get(it.branchId) ?? `فرع #${it.branchId}` : null);
                  const isZeroCashRounding = isCash && roundCash250(it.remainingAmount).isZero();
                  return (
                    <label
                      key={it.itemId}
                      className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 hover:bg-muted/40"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => toggleItem(it.itemId, e.target.checked)}
                          className="size-4 accent-primary"
                        />
                        <span className="font-medium truncate">{it.employeeName}</span>
                        {rowBranchName && (
                          <span className="rounded border bg-muted/40 px-1.5 py-0.5 text-2xs text-muted-foreground shrink-0">
                            {rowBranchName}
                          </span>
                        )}
                        <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground shrink-0">
                          {paymentMethodProse(pref)}
                        </span>
                        {isZeroCashRounding && (
                          <span className="rounded badge-stock-low px-1.5 py-0.5 text-2xs shrink-0">
                            تقريب صفري
                          </span>
                        )}
                      </span>
                      <span className="font-semibold tabular-nums shrink-0" dir="ltr">
                        {formatRemainingCell(it.remainingAmount)}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {showFundingModeControl && (
            <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <Label htmlFor="payroll-funding-mode" className="text-xs">
                    نمط تمويل الصرف بين الفروع
                  </Label>
                  <AppSelect
                    id="payroll-funding-mode"
                    value={fundingMode}
                    disabled={pay.isPending}
                    onValueChange={(next) => {
                      clientRequestIdRef.current = newClientRequestId();
                      setFundingMode(next as "PER_BRANCH" | "CENTRALIZED");
                    }}
                    className="mt-1 w-full"
                  >
                    <option value="PER_BRANCH">من خزينة كل فرع على حدة (الافتراضي)</option>
                    <option value="CENTRALIZED">صرف مركزي من فرع واحد (قيد تسوية بين الفروع)</option>
                  </AppSelect>
                </div>
                {fundingMode === "CENTRALIZED" && (
                  <div>
                    <Label htmlFor="payroll-central-branch" className="text-xs">
                      فرع الصرف المركزي
                    </Label>
                    <AppSelect
                      id="payroll-central-branch"
                      value={centralBranchId}
                      disabled={pay.isPending}
                      onValueChange={(next) => {
                        clientRequestIdRef.current = newClientRequestId();
                        setCentralBranchId(next);
                      }}
                      className="mt-1 w-full"
                    >
                      <option value="">اختر فرع الصرف النشط…</option>
                      {activeBranches.map((b) => {
                        const bal = treasuryBalanceByBranch.get(b.id);
                        return (
                          <option key={b.id} value={String(b.id)}>
                            {bal != null ? `${b.name} (${iqd(bal)} د.ع)` : b.name}
                          </option>
                        );
                      })}
                    </AppSelect>
                  </div>
                )}
              </div>
              {fundingMode === "CENTRALIZED" && centralBranchLabel && (
                <p className="text-2xs text-muted-foreground">
                  تُصرف كامل الدفعة من {centralBranchLabel} مع ترحيل قيد تسوية بين الفروع لرواتب الفروع الأخرى.
                </p>
              )}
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
              onChange={(next) => {
                clientRequestIdRef.current = newClientRequestId();
                setRail(next);
              }}
              hideSingleBranchPreview={usesPerBranchTreasuryReadiness}
              onLiveCashStateChange={setSingleRailCashState}
              disabled={pay.isPending}
            />
          )}

          {showPerBranchReadinessTable && (
            <BranchTreasuryReadinessTable
              summary={perBranchReadiness}
              isLoading={allTreasuryQ.isLoading}
              hideTreasury={allTreasuryQ.data?.hideTreasury}
              onSwitchCentralized={
                owner
                  ? (targetBranchId) => {
                      clientRequestIdRef.current = newClientRequestId();
                      setFundingMode("CENTRALIZED");
                      setCentralBranchId(String(targetBranchId));
                    }
                  : undefined
              }
              onSelectFundedBranches={hasItemSelection ? selectFundedBranchesOnly : undefined}
            />
          )}

          {multiBranchDrawerBlocked && (
            <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive" role="alert">
              الموظفون المحددون يتبعون أكثر من فرع؛ فعّل خيار الصرف المركزي من فرع الوردية، أو حدّد موظفي فرع واحد، أو اصرف من خزينة كل فرع.
            </p>
          )}

          <div>
            <Label htmlFor="payroll-payment-date">تاريخ الدفع الفعلي</Label>
            <Input
              id="payroll-payment-date"
              type="date"
              value={paymentDate}
              onChange={(event) => setPaymentDate(event.target.value)}
              dir="ltr"
              className="mt-1"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              اتركه فارغاً لاستعمال تاريخ بغداد اليوم. لا يجوز أن يسبق تاريخ الاستحقاق.
            </p>
          </div>

          {!isZeroNetRun && (
            <div>
              <Label htmlFor="payroll-print-mode">
                {selectedItems.length > 1
                  ? "طباعة كشف صرف الدفعة تلقائياً"
                  : "طباعة سند صرف الدفعة تلقائياً"}
              </Label>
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
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            disabled={!can("payroll.pay") || !canSubmit}
            onClick={async () => {
              if (!run) return;
              const targetCount = hasItemSelection ? selectedItems.length : run.employeeCount;
              const fundingNote =
                resolvedCentralBranchId != null && centralBranchLabel
                  ? ` (صرف مركزي من ${centralBranchLabel} مع تسوية بين الفروع)`
                  : "";
              const approved = await confirm({
                variant: "danger",
                title: `صرف مسيّر ${run.period}`,
                description: isZeroNetRun
                  ? "سيُقفل المسيّر بلا حركة نقدية لأن صافي الالتزامات صفر."
                  : `سيُصرف ${iqd(actualPayoutTotal.toFixed(2))} د.ع وتسوى التزامات ${targetCount} موظف عبر ${paymentMethodProse(rail.paymentMethod)}${fundingNote}.`,
                confirmText: "تنفيذ الصرف",
                requireText: "صرف",
              });
              if (!approved) return;
              pay.mutate({
                id: Number(run.id),
                paymentMethod: rail.paymentMethod,
                cashBucket: rail.paymentMethod === "CASH" ? rail.cashBucket : null,
                shiftId:
                  rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER"
                    ? rail.shiftId
                    : null,
                payingBranchId: resolvedCentralBranchId,
                paymentDate: paymentDate || null,
                cardLastFour:
                  rail.paymentMethod === "CARD" ? rail.cardLastFour.trim() || null : null,
                referenceNumber:
                  rail.paymentMethod !== "CASH" ? rail.referenceNumber.trim() || null : null,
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
