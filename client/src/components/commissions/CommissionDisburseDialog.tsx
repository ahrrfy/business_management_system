import { useEffect, useMemo, useRef, useState } from "react";
import { CheckSquare, Square, Wallet } from "lucide-react";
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
  BranchTreasuryReadinessTable,
  evaluateBranchTreasuryReadiness,
  type BranchTreasuryRequirement,
} from "@/components/hr/BranchTreasuryReadinessTable";
import {
  createInitialEmployeePaymentRailValue,
  EmployeePaymentRailFields,
  isEmployeePaymentRailValid,
  type EmployeeLiveCashState,
  type EmployeePaymentRailValue,
} from "@/components/hr/EmployeePaymentRailFields";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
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
  const { can } = useCatalogPeopleOperationAccess();
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: open });
  // الافتراضي للخزينة: "" (null) = «حسب فرع كل موظف» بدل إجبار كل الفروع على فرع واحد
  const [branchId, setBranchId] = useState<string>("");
  const [rail, setRail] = useState<EmployeePaymentRailValue>(() =>
    createInitialEmployeePaymentRailValue(isOwner),
  );
  const [selectedLineIds, setSelectedLineIds] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [singleRailCashState, setSingleRailCashState] = useState<EmployeeLiveCashState>({
    insufficient: false,
    isLoading: false,
    available: null,
    after: null,
    deficit: null,
  });

  const unpaidPositiveLines = useMemo(
    () =>
      (run?.lines ?? []).filter(
        (l) => D(l.commissionAmount).gt(0) && !l.standaloneReceipt,
      ),
    [run?.lines],
  );

  const initContextRef = useRef({
    isOwner,
    defaultBranchId,
    unpaidPositiveLines,
    firstBranchId: branchesQ.data?.[0]?.id ?? null,
  });
  initContextRef.current = {
    isOwner,
    defaultBranchId,
    unpaidPositiveLines,
    firstBranchId: branchesQ.data?.[0]?.id ?? null,
  };

  // تهيئة النموذج مرة واحدة عند فتح النافذة أو تبديل التشغيلة فقط — لا يُعاد تصفير اختيارات المستخدم أو requestKey عند تحديث branchesQ أو refetch في الخلفية
  const runId = run?.id ?? null;
  useEffect(() => {
    if (!open) return;
    const ctx = initContextRef.current;
    const initialRail = createInitialEmployeePaymentRailValue(ctx.isOwner);
    setRail(initialRail);
    setNote("");
    setSingleRailCashState({
      insufficient: false,
      isLoading: false,
      available: null,
      after: null,
      deficit: null,
    });
    setRequestKey(crypto.randomUUID());
    setSelectedLineIds(ctx.unpaidPositiveLines.map((l) => Number(l.id)));
    if (initialRail.paymentMethod === "CASH" && initialRail.cashBucket === "DRAWER") {
      const firstBranch =
        ctx.defaultBranchId ??
        ctx.unpaidPositiveLines.find((l) => l.branchId != null)?.branchId ??
        ctx.firstBranchId ??
        null;
      setBranchId(firstBranch != null ? String(firstBranch) : "");
    } else {
      setBranchId("");
    }
  }, [open, runId]);

  const isDrawerMode =
    rail.paymentMethod === "CASH" && rail.cashBucket === "DRAWER";

  // عند الانتقال إلى «درج الوردية» نحتاج فرعاً محدداً لتحميل الورديات المفتوحة
  useEffect(() => {
    if (!open || !isDrawerMode || branchId) return;
    const fallback =
      defaultBranchId ??
      unpaidPositiveLines.find((l) => l.branchId != null)?.branchId ??
      branchesQ.data?.[0]?.id ??
      null;
    if (fallback != null) setBranchId(String(fallback));
  }, [open, isDrawerMode, branchId, defaultBranchId, unpaidPositiveLines, branchesQ.data]);

  const selectedSet = useMemo(() => new Set(selectedLineIds), [selectedLineIds]);
  const selectedLines = useMemo(
    () => unpaidPositiveLines.filter((l) => selectedSet.has(Number(l.id))),
    [unpaidPositiveLines, selectedSet],
  );

  const totalSelected = useMemo(
    () =>
      round2(
        selectedLines.reduce(
          (sum, l) => sum.plus(D(l.commissionAmount)),
          D(0),
        ),
      ).toFixed(2),
    [selectedLines],
  );

  const allSelected =
    unpaidPositiveLines.length > 0 &&
    selectedLines.length === unpaidPositiveLines.length;

  function toggleLine(lineId: number) {
    setSelectedLineIds((prev) =>
      prev.includes(lineId) ? prev.filter((id) => id !== lineId) : [...prev, lineId],
    );
  }

  function toggleAll() {
    if (allSelected) {
      setSelectedLineIds([]);
    } else {
      setSelectedLineIds(unpaidPositiveLines.map((l) => Number(l.id)));
    }
  }

  const disburse = trpc.commissions.runs.disburse.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم صرف عمولات ${res.period} لعدد ${res.disbursedCount} موظف بإجمالي ${iqd(res.totalDisbursedAmount)} د.ع`,
      );
      onOpenChange(false);
      await onDisbursed();
    },
    onError: (err) => notify.err(err),
  });

  const numericBranchId = branchId ? Number(branchId) : null;
  const isAutoSplitTreasury =
    rail.paymentMethod === "CASH" &&
    (rail.cashBucket ?? "TREASURY") === "TREASURY" &&
    numericBranchId == null;

  const allTreasuryQ = trpc.treasury?.getDashboard?.useQuery
    ? trpc.treasury.getDashboard.useQuery(
        {},
        { enabled: open && isAutoSplitTreasury && can("treasury.getDashboard") },
      )
    : { data: undefined, isLoading: false };

  const branchRequirements = useMemo<BranchTreasuryRequirement[]>(() => {
    const grouped = new Map<number, { branchId: number; branchName: string; count: number; total: ReturnType<typeof D> }>();
    for (const l of selectedLines) {
      if (l.branchId == null) continue;
      const bid = Number(l.branchId);
      if (bid <= 0) continue;
      const cur = grouped.get(bid) ?? {
        branchId: bid,
        branchName: l.branchName || `فرع #${bid}`,
        count: 0,
        total: D(0),
      };
      cur.count += 1;
      cur.total = round2(cur.total.plus(D(l.commissionAmount)));
      grouped.set(bid, cur);
    }
    return Array.from(grouped.values()).map((g) => ({
      branchId: g.branchId,
      branchName: g.branchName,
      count: g.count,
      requiredAmount: g.total.toFixed(2),
    }));
  }, [selectedLines]);

  const autoSplitReadiness = useMemo(
    () =>
      evaluateBranchTreasuryReadiness(
        branchRequirements,
        allTreasuryQ.data?.hideTreasury ? undefined : allTreasuryQ.data?.treasuryBalances,
        { totalRequiredOverride: totalSelected },
      ),
    [branchRequirements, allTreasuryQ.data, totalSelected],
  );

  const railValid = isEmployeePaymentRailValid(rail);
  const branchValid = isDrawerMode
    ? numericBranchId != null && numericBranchId > 0
    : true;
  const cashBlocked = isAutoSplitTreasury
    ? allTreasuryQ.isLoading || autoSplitReadiness.blocked
    : rail.paymentMethod === "CASH" &&
      (singleRailCashState.insufficient || singleRailCashState.isLoading);
  const canSubmit =
    !disburse.isPending &&
    selectedLines.length > 0 &&
    railValid &&
    branchValid &&
    !cashBlocked;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>
            صرف العمولات المستقل — {run?.period ?? ""}
          </DialogTitle>
          <DialogDescription>
            يصرف هذا المسار العمولات المعتمدة بسندات صرف محاسبية مستقلة دون انتظار أو تعطيل مسيّر الرواتب، مع منع ازدواج الصرف تلقائياً.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1 overflow-y-auto pe-1">
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs flex items-center justify-between">
            <span className="text-muted-foreground">
              المحدّد للصرف ({selectedLines.length} من {unpaidPositiveLines.length} موظف):
            </span>
            <span className="font-bold tabular-nums text-money-positive" dir="ltr">
              {iqd(totalSelected)} د.ع
            </span>
          </div>

          {unpaidPositiveLines.length > 0 && (
            <div className="rounded-lg border p-2 space-y-1.5">
              <div className="flex items-center justify-between text-xs pb-1 border-b">
                <span className="font-medium text-foreground">اختيار المستحقين للصرف</span>
                <button
                  type="button"
                  onClick={toggleAll}
                  className="text-primary hover:underline text-2xs font-medium cursor-pointer"
                >
                  {allSelected ? "إلغاء تحديد الكل" : "تحديد الكل"}
                </button>
              </div>
              <div className="max-h-36 overflow-y-auto divide-y">
                {unpaidPositiveLines.map((l) => {
                  const id = Number(l.id);
                  const checked = selectedSet.has(id);
                  return (
                    <label
                      key={id}
                      className="flex items-center justify-between gap-2 py-1.5 px-1 text-xs cursor-pointer hover:bg-muted/30 rounded"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          className="sr-only"
                          checked={checked}
                          onChange={() => toggleLine(id)}
                        />
                        {checked ? (
                          <CheckSquare className="size-4 text-primary shrink-0" aria-hidden />
                        ) : (
                          <Square className="size-4 text-muted-foreground shrink-0" aria-hidden />
                        )}
                        <span className="truncate font-medium">{l.employeeName}</span>
                        {l.branchName && (
                          <span className="text-2xs text-muted-foreground truncate">
                            ({l.branchName})
                          </span>
                        )}
                      </span>
                      <span className="tabular-nums font-semibold shrink-0" dir="ltr">
                        {iqd(l.commissionAmount)}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="comm-disburse-branch">فرع الخزينة / الصرف</Label>
            <AppSelect
              id="comm-disburse-branch"
              value={branchId}
              onValueChange={setBranchId}
              aria-label="فرع الصرف"
            >
              {!isDrawerMode && <option value="">حسب فرع كل موظف (تلقائي)</option>}
              {isDrawerMode && <option value="">اختر فرع الوردية…</option>}
              {(branchesQ.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
            {!isDrawerMode && numericBranchId == null && (
              <p className="text-2xs text-muted-foreground">
                سيُصرف سند كل موظف من خزينة فرعه المسجّل تلقائياً دون خلط أرصدة الفروع.
              </p>
            )}
          </div>

          <EmployeePaymentRailFields
            idPrefix="comm-disburse-rail"
            direction="OUT"
            branchId={numericBranchId}
            amount={totalSelected}
            isOwner={isOwner}
            value={rail}
            onChange={setRail}
            hideSingleBranchPreview={isAutoSplitTreasury}
            onLiveCashStateChange={setSingleRailCashState}
            disabled={disburse.isPending}
          />

          {isAutoSplitTreasury && branchRequirements.length > 0 && (
            <BranchTreasuryReadinessTable
              summary={autoSplitReadiness}
              isLoading={allTreasuryQ.isLoading}
              hideTreasury={allTreasuryQ.data?.hideTreasury}
              onSwitchCentralized={(targetBranchId) => setBranchId(String(targetBranchId))}
              onSelectFundedBranches={(fundedIds) => {
                const allowed = new Set(fundedIds);
                setSelectedLineIds(
                  unpaidPositiveLines
                    .filter((l) => l.branchId != null && allowed.has(Number(l.branchId)))
                    .map((l) => Number(l.id)),
                );
              }}
            />
          )}

          <div className="space-y-1">
            <Label htmlFor="comm-disburse-note">ملاحظة السند (اختياري)</Label>
            <Input
              id="comm-disburse-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="بيان إضافي يظهر في وصف سند الصرف..."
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
              const lineIdsPayload =
                selectedLines.length < unpaidPositiveLines.length
                  ? selectedLines.map((l) => Number(l.id))
                  : undefined;
              disburse.mutate({
                runId: Number(run.id),
                lineIds: lineIdsPayload,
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
