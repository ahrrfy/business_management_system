import { useEffect, useRef } from "react";
import { CASH_BUCKET_LABELS } from "@shared/hr";
import {
  INBOUND_ENABLED_PAYMENT_METHODS,
  type InboundEnabledPaymentMethod,
} from "@shared/inboundPaymentPolicy";
import { paymentMethodProse } from "@shared/terms";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { iqd } from "@/lib/hr/ui";
import { D, moneyInput, round2 } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { selectClsSm } from "@/lib/ui/formStyles";

export type EmployeePaymentMethod = InboundEnabledPaymentMethod;
export type EmployeeCashBucket = "TREASURY" | "DRAWER";

export interface EmployeePaymentRailValue {
  paymentMethod: EmployeePaymentMethod;
  cashBucket: EmployeeCashBucket | null;
  shiftId: number | null;
  referenceNumber: string;
  cardLastFour: string;
}

export function createInitialEmployeePaymentRailValue(
  isOwner: boolean,
): EmployeePaymentRailValue {
  return {
    paymentMethod: "CASH",
    cashBucket: isOwner ? "TREASURY" : "DRAWER",
    shiftId: null,
    referenceNumber: "",
    cardLastFour: "",
  };
}

export interface EmployeeLiveCashState {
  insufficient: boolean;
  isLoading: boolean;
  available: string | null;
  after: string | null;
  deficit: string | null;
}

export interface EmployeePaymentRailFieldsProps {
  idPrefix?: string;
  direction: "IN" | "OUT";
  branchId: number | null | undefined;
  amount: string;
  isOwner: boolean;
  value: EmployeePaymentRailValue;
  onChange: (next: EmployeePaymentRailValue) => void;
  /** Some flows (e.g. employee advance repayment) require a reference on CARD too. */
  requireReferenceForCard?: boolean;
  /** Hide single-branch live balance preview when parent renders a multi-branch readiness table. */
  hideSingleBranchPreview?: boolean;
  /** Reports live cash sufficiency so parent dialogs can block submit pre-flight. */
  onLiveCashStateChange?: (state: EmployeeLiveCashState) => void;
  disabled?: boolean;
}

export function isEmployeePaymentRailValid(
  value: EmployeePaymentRailValue,
  options?: { requireReferenceForCard?: boolean },
): boolean {
  if (value.paymentMethod === "CASH") {
    if (value.cashBucket === "TREASURY") return true;
    if (value.cashBucket === "DRAWER") {
      return value.shiftId != null && Number.isInteger(value.shiftId) && value.shiftId > 0;
    }
    return false;
  }
  const ref = value.referenceNumber.trim();
  const last4 = value.cardLastFour.trim();
  if (value.paymentMethod === "CARD") {
    const last4Valid = /^\d{4}$/.test(last4);
    if (options?.requireReferenceForCard) {
      return last4Valid && ref.length > 0;
    }
    if (last4.length > 0 && !last4Valid) return false;
    return last4Valid || ref.length > 0;
  }
  return ref.length > 0;
}

export function EmployeePaymentRailFields({
  idPrefix = "emp-rail",
  direction,
  branchId,
  amount,
  isOwner,
  value,
  onChange,
  requireReferenceForCard = false,
  hideSingleBranchPreview = false,
  onLiveCashStateChange,
  disabled = false,
}: EmployeePaymentRailFieldsProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const effectiveBranchId = branchId && branchId > 0 ? Number(branchId) : 0;
  const isCash = value.paymentMethod === "CASH";
  const effectiveBucket: EmployeeCashBucket =
    value.cashBucket ?? (isOwner ? "TREASURY" : "DRAWER");

  const currentShiftQ = trpc.shifts?.current?.useQuery
    ? trpc.shifts.current.useQuery(
        { branchId: effectiveBranchId },
        { enabled: can("shifts.current") && isCash && effectiveBucket === "DRAWER" && effectiveBranchId > 0 },
      )
    : { data: undefined, isLoading: false };
  const openShiftsQ = trpc.treasury?.getOpenShifts?.useQuery
    ? trpc.treasury.getOpenShifts.useQuery(
        { branchId: effectiveBranchId },
        { enabled: can("treasury.getOpenShifts") && isCash && effectiveBucket === "DRAWER" && effectiveBranchId > 0 },
      )
    : { data: undefined, isLoading: false };
  const dashboardQ = trpc.treasury?.getDashboard?.useQuery
    ? trpc.treasury.getDashboard.useQuery(
        { branchId: effectiveBranchId },
        {
          enabled:
            !hideSingleBranchPreview &&
            can("treasury.getDashboard") &&
            isCash &&
            effectiveBucket === "TREASURY" &&
            effectiveBranchId > 0,
        },
      )
    : { data: undefined, isLoading: false };

  const openShifts = (openShiftsQ.data ?? []).filter((s) => Number(s.branchId) === effectiveBranchId);
  const ownShiftId = currentShiftQ.data?.id ? Number(currentShiftQ.data.id) : null;
  const prevBranchRef = useRef<number>(effectiveBranchId);

  useEffect(() => {
    const branchChanged = prevBranchRef.current !== effectiveBranchId;
    if (branchChanged) {
      prevBranchRef.current = effectiveBranchId;
    }
    if (!isCash) {
      if (value.cashBucket !== null || value.shiftId !== null) {
        onChange({ ...value, cashBucket: null, shiftId: null });
      }
      return;
    }
    if (value.cashBucket == null) {
      onChange({
        ...value,
        cashBucket: effectiveBucket,
        shiftId: effectiveBucket === "DRAWER" ? ownShiftId : null,
        referenceNumber: "",
        cardLastFour: "",
      });
      return;
    }
    if (value.cashBucket === "TREASURY" && value.shiftId !== null) {
      onChange({ ...value, shiftId: null });
      return;
    }
    if (value.cashBucket === "DRAWER") {
      const candidate =
        ownShiftId ??
        (isOwner && openShifts.length === 1 ? Number(openShifts[0]!.shiftId) : null);
      const staleNonOwnerShift =
        !isOwner && currentShiftQ.data !== undefined && value.shiftId !== ownShiftId;
      const staleOwnerShift =
        isOwner &&
        value.shiftId != null &&
        openShiftsQ.data !== undefined &&
        !openShifts.some((s) => Number(s.shiftId) === Number(value.shiftId));
      if (branchChanged || staleNonOwnerShift || staleOwnerShift) {
        if (value.shiftId !== candidate) {
          onChange({ ...value, shiftId: candidate });
        }
        return;
      }
      if (value.shiftId == null && candidate != null) {
        onChange({ ...value, shiftId: candidate });
      }
    }
  }, [
    effectiveBranchId,
    isCash,
    effectiveBucket,
    ownShiftId,
    currentShiftQ.data,
    openShiftsQ.data,
    isOwner,
    openShifts,
    value,
    onChange,
  ]);

  const parsedAmount = round2(moneyInput(amount));
  const treasuryRow = (dashboardQ.data?.treasuryBalances ?? []).find(
    (row) => Number(row.branchId) === effectiveBranchId,
  );
  const selectedShiftCard = openShifts.find(
    (s) => Number(s.shiftId) === Number(value.shiftId),
  );
  const liveAvailableStr =
    isCash && effectiveBucket === "TREASURY"
      ? dashboardQ.data && !dashboardQ.data.hideTreasury && treasuryRow
        ? treasuryRow.balance
        : null
      : isCash &&
          effectiveBucket === "DRAWER" &&
          selectedShiftCard &&
          !selectedShiftCard.blindCountProtected
        ? selectedShiftCard.expectedCash
        : null;

  const liveBefore = liveAvailableStr != null ? D(liveAvailableStr) : null;
  const liveAfter =
    liveBefore != null
      ? round2(
          direction === "OUT"
            ? liveBefore.minus(parsedAmount)
            : liveBefore.plus(parsedAmount),
        )
      : null;
  const insufficientLiveCash =
    direction === "OUT" &&
    liveBefore != null &&
    parsedAmount.gt(0) &&
    parsedAmount.gt(liveBefore);
  const liveAvailableFixed = liveBefore != null ? liveBefore.toFixed(2) : null;
  const liveAfterFixed = liveAfter != null ? liveAfter.toFixed(2) : null;
  const liveDeficitFixed =
    insufficientLiveCash && liveBefore != null
      ? round2(parsedAmount.minus(liveBefore)).toFixed(2)
      : null;

  const liveCashLoading =
    isCash &&
    !hideSingleBranchPreview &&
    ((effectiveBucket === "TREASURY" && Boolean(dashboardQ.isLoading)) ||
      (effectiveBucket === "DRAWER" && Boolean(openShiftsQ.isLoading)));

  const cashStateCallbackRef = useRef(onLiveCashStateChange);
  cashStateCallbackRef.current = onLiveCashStateChange;
  useEffect(() => {
    cashStateCallbackRef.current?.({
      insufficient: !hideSingleBranchPreview && insufficientLiveCash,
      isLoading: liveCashLoading,
      available: hideSingleBranchPreview ? null : liveAvailableFixed,
      after: hideSingleBranchPreview ? null : liveAfterFixed,
      deficit: hideSingleBranchPreview ? null : liveDeficitFixed,
    });
  }, [
    hideSingleBranchPreview,
    insufficientLiveCash,
    liveCashLoading,
    liveAvailableFixed,
    liveAfterFixed,
    liveDeficitFixed,
  ]);

  return (
    <div className="space-y-2.5">
      <div>
        <Label htmlFor={`${idPrefix}-method`}>
          {direction === "OUT" ? "طريقة الصرف" : "طريقة القبض"}
        </Label>
        <AppSelect
          id={`${idPrefix}-method`}
          className={`${selectClsSm} w-full h-9 mt-1`}
          value={value.paymentMethod}
          disabled={disabled}
          onValueChange={(nextMethod) => {
            const method = nextMethod as EmployeePaymentMethod;
            if (method === "CASH") {
              const bucket: EmployeeCashBucket = isOwner ? "TREASURY" : "DRAWER";
              onChange({
                paymentMethod: "CASH",
                cashBucket: bucket,
                shiftId: bucket === "DRAWER" ? ownShiftId : null,
                referenceNumber: "",
                cardLastFour: "",
              });
            } else {
              onChange({
                paymentMethod: method,
                cashBucket: null,
                shiftId: null,
                referenceNumber: value.referenceNumber,
                cardLastFour: method === "CARD" ? value.cardLastFour : "",
              });
            }
          }}
        >
          {INBOUND_ENABLED_PAYMENT_METHODS.map((method) => (
            <option key={method} value={method}>
              {paymentMethodProse(method)}
            </option>
          ))}
        </AppSelect>
      </div>

      {isCash && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <Label htmlFor={`${idPrefix}-bucket`}>مصدر النقد</Label>
            <AppSelect
              id={`${idPrefix}-bucket`}
              className={`${selectClsSm} w-full h-9 mt-1`}
              value={effectiveBucket}
              disabled={disabled}
              onValueChange={(nextBucket) => {
                const bucket = nextBucket as EmployeeCashBucket;
                onChange({
                  ...value,
                  paymentMethod: "CASH",
                  cashBucket: bucket,
                  shiftId: bucket === "DRAWER" ? ownShiftId : null,
                  referenceNumber: "",
                  cardLastFour: "",
                });
              }}
            >
              <option value="TREASURY">{CASH_BUCKET_LABELS.TREASURY}</option>
              <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
            </AppSelect>
          </div>

          {effectiveBucket === "DRAWER" && (
            <div>
              <Label htmlFor={`${idPrefix}-shift`}>درج الوردية المفتوحة</Label>
              {isOwner && openShifts.length > 0 ? (
                <AppSelect
                  id={`${idPrefix}-shift`}
                  className={`${selectClsSm} w-full h-9 mt-1`}
                  value={value.shiftId != null ? String(value.shiftId) : ""}
                  disabled={disabled}
                  onValueChange={(nextShift) =>
                    onChange({
                      ...value,
                      shiftId: nextShift ? Number(nextShift) : null,
                    })
                  }
                >
                  <option value="">اختر وردية مفتوحة…</option>
                  {openShifts.map((shift) => (
                    <option key={shift.shiftId} value={String(shift.shiftId)}>
                      #{shift.shiftId} — {shift.userName || `مستخدم #${shift.userId}`} ({iqd(shift.expectedCash)} د.ع)
                    </option>
                  ))}
                </AppSelect>
              ) : (
                <div
                  id={`${idPrefix}-shift`}
                  className="mt-1 flex h-9 items-center rounded-md border bg-muted/40 px-2.5 text-xs"
                >
                  {currentShiftQ.isLoading
                    ? "جارٍ التحقق من الوردية…"
                    : ownShiftId != null
                      ? `ورديتك المفتوحة #${ownShiftId}`
                      : "لا توجد وردية مفتوحة"}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {isCash && !hideSingleBranchPreview && liveBefore != null && liveAfter != null && (
        <div
          className={`rounded border p-2 text-xs ${
            insufficientLiveCash
              ? "border-destructive/40 bg-destructive/5 text-destructive"
              : "bg-muted/30 text-muted-foreground"
          }`}
        >
          <div className="flex flex-wrap justify-between gap-2">
            <span>الرصيد المتاح حالياً:</span>
            <strong dir="ltr" className="tabular-nums">
              {iqd(liveBefore.toFixed(2))} د.ع
            </strong>
          </div>
          {parsedAmount.gt(0) && (
            <div className="mt-1 flex flex-wrap justify-between gap-2">
              <span>الرصيد المتوقع بعد الحركة:</span>
              <strong dir="ltr" className="tabular-nums">
                {iqd(liveAfter.toFixed(2))} د.ع
              </strong>
            </div>
          )}
          {insufficientLiveCash && liveDeficitFixed != null && (
            <div className="mt-1 flex flex-wrap justify-between gap-2 border-t border-destructive/20 pt-1 font-semibold">
              <span>العجز المطلوب تغطيته قبل الصرف:</span>
              <strong dir="ltr" className="tabular-nums">
                {iqd(liveDeficitFixed)} د.ع
              </strong>
            </div>
          )}
        </div>
      )}

      {!isCash && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {value.paymentMethod === "CARD" && (
            <div>
              <Label htmlFor={`${idPrefix}-last4`}>آخر 4 أرقام البطاقة</Label>
              <Input
                id={`${idPrefix}-last4`}
                className="mt-1 h-9"
                dir="ltr"
                inputMode="numeric"
                maxLength={4}
                disabled={disabled}
                value={value.cardLastFour}
                onChange={(e) =>
                  onChange({
                    ...value,
                    cardLastFour: e.target.value.replace(/\D/g, "").slice(0, 4),
                  })
                }
                placeholder="1234"
              />
            </div>
          )}
          <div className={value.paymentMethod === "CARD" ? "" : "sm:col-span-2"}>
            <Label htmlFor={`${idPrefix}-ref`}>
              {value.paymentMethod === "CARD" && !requireReferenceForCard
                ? "رقم المرجع الخارجي (أو أرقام البطاقة)"
                : "رقم المرجع الخارجي (إلزامي)"}
            </Label>
            <Input
              id={`${idPrefix}-ref`}
              className="mt-1 h-9"
              dir="ltr"
              maxLength={100}
              disabled={disabled}
              value={value.referenceNumber}
              onChange={(e) =>
                onChange({ ...value, referenceNumber: e.target.value })
              }
              placeholder="TRX-..."
            />
          </div>
        </div>
      )}
    </div>
  );
}
