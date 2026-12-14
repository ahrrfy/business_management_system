import { useMemo } from "react";
import { D, moneyInput, round2 } from "@/lib/money";
import { computeReturnTotal } from "@/lib/returnTotal";
import { refundDueAfterReturn } from "@shared/predicates/invoiceRemaining";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { ReturnComposerProps } from "./returnComposerTypes";
import type { useReturnComposerState } from "./useReturnComposerState";
export function useReturnComposerSettlement(
  ctx: Pick<
    ReturnType<typeof useReturnComposerState> & ReturnComposerProps,
    | "withdrawControlPermission"
    | "withdrawLegacyPermission"
    | "qty"
    | "selectedExtraIds"
    | "lockedExtraAmountsById"
    | "manualAmount"
    | "railState"
    | "inv"
    | "isWalkIn"
    | "isDeliveryReversal"
    | "deductDeliveryFee"
    | "approvingRequestId"
  >,
) {
  const {
    withdrawControlPermission,
    withdrawLegacyPermission,
    qty,
    selectedExtraIds,
    lockedExtraAmountsById,
    manualAmount,
    railState,
    inv,
    isWalkIn,
    isDeliveryReversal,
    deductDeliveryFee,
    approvingRequestId,
  } = ctx;

  const selectedExtraChargeLines = useMemo(
    () =>
      (inv?.extraCharges?.lines ?? [])
        .filter((ch) => D(ch.remainingAmount).gt(0) && selectedExtraIds[ch.chargeId])
        .map((ch) => {
          const remD = D(ch.remainingAmount);
          const lockedRaw = lockedExtraAmountsById?.[ch.chargeId];
          const lockedD = lockedRaw != null ? D(lockedRaw) : null;
          const effAmtD =
            lockedD != null
              ? round2(remD.lt(lockedD) ? remD : lockedD)
              : remD;
          const nonStoreD = remD
            .minus(D(ch.storePaidRemaining))
            .clamp(0, Infinity);
          const effStorePaidD = round2(
            effAmtD.minus(nonStoreD).clamp(0, Infinity),
          );
          return {
            chargeId: ch.chargeId,
            description: ch.description,
            amount: effAmtD.toFixed(2),
            storePaidRemaining: effStorePaidD.toFixed(2),
          };
        }),
    [inv?.extraCharges?.lines, selectedExtraIds, lockedExtraAmountsById],
  );

  const goodsReturnValue = useMemo(
    () => (inv ? D(computeReturnTotal(inv.items, qty, inv)) : D(0)),
    [inv, qty],
  );

  const extraReturnValue = useMemo(
    () =>
      selectedExtraChargeLines.reduce(
        (acc, ch) => acc.plus(D(ch.amount)),
        D(0),
      ),
    [selectedExtraChargeLines],
  );

  /** قيمة المرتجع الكلية = الأصناف المختارة + الأجور الإضافية المختارة. */
  const returnValue = useMemo(
    () => round2(goodsReturnValue.plus(extraReturnValue)),
    [goodsReturnValue, extraReturnValue],
  );

  const deliveryFeeDeductionD = useMemo(() => {
    if (!deductDeliveryFee || !goodsReturnValue.gt(0)) return D(0);
    const eligible = round2(
      D(inv?.eligibleDeliveryFeeDeduction ?? "0").clamp(0, Infinity),
    );
    return round2(
      eligible.lt(goodsReturnValue) ? eligible : goodsReturnValue,
    );
  }, [deductDeliveryFee, goodsReturnValue, inv?.eligibleDeliveryFeeDeduction]);

  const netReturnValueAfterFee = useMemo(
    () => round2(returnValue.minus(deliveryFeeDeductionD).clamp(0, Infinity)),
    [returnValue, deliveryFeeDeductionD],
  );

  /**
   * الرافدُ المختار في المنتقي ⇒ طريقةُ الردّ في عقد الخادم: الدرجُ والخزينةُ نقدٌ (`CASH`)،
   * والفرقُ بينهما درجٌ يُرسَل أو لا (بلا درجٍ يوجّه الخادمُ الإداريَّ إلى الخزينة).
   */
  const pickedRail = railState?.selection?.rail ?? null;

  const method: "CASH" | "CARD" = pickedRail === "CARD" ? "CARD" : "CASH";

  const shiftId =
    pickedRail === "DRAWER"
      ? (railState?.selection?.refundShiftId ?? null)
      : null;

  const cardReference = railState?.selection?.cardReference ?? "";

  const usesTreasury = pickedRail === "TREASURY";

  const hasRemainingGoodsItems = (inv?.items ?? []).some(
    (it) => it.remaining > 0,
  );
  const hasSelectedExtraCharges =
    selectedExtraChargeLines.length > 0 ||
    (!hasRemainingGoodsItems && Boolean(inv?.extraCharges?.hasRemaining));

  const options =
    (hasSelectedExtraCharges
      ? (inv?.combinedRefundOptions ?? inv?.refundOptions)
      : (inv?.goodsRefundOptions ?? inv?.refundOptions)) ?? [];

  // الزبون العابر لا يملك ذمّةً معلّقة؛ نعرض فقط رافدي الردّ الفوريّ المعتمدين.
  const visibleRefundOptions = isWalkIn
    ? options.filter(
        (option) => option.method === "CASH" || option.method === "CARD",
      )
    : options;

  const activeOption = options.find((o) => o.method === method);

  /** السقف الفعليّ = الأقلّ من صافي قيمة المرتجع (بعد استقطاع الأجرة إن فُعّل) وسقف الرافد — **نفس معادلة الخادم حرفياً**. */
  const railCap = useMemo(() => {
    const cap = D(activeOption?.cap ?? "0");
    return netReturnValueAfterFee.lte(cap) ? netReturnValueAfterFee : cap;
  }, [activeOption?.cap, netReturnValueAfterFee]);

  /**
   * المستحقّ للزبون فعلاً = ما دفعه فوق ما يبقى عليه **بعد** هذا المرتجع.
   * السقف وحده لا يكفي: هو يحرس «لا نردّ أكثر ممّا قبضنا» ولا يحرس «لا نردّ ما هو مستحقٌّ لنا».
   * فاتورةٌ آجلة بعربونٍ ٤٠٪ يُرجَع منها صنفٌ كان السقف يعرض ردّاً نقدياً كاملاً بنقرة، والعميل
   * ما زال مديناً — نُعطي نقداً لمن يدين لنا. الافتراضيّ صار الأقلّ منهما.
   */
  const customerOwedBack = useMemo(() => {
    const goodsStorePaid = D(inv?.refundablePaidAmount ?? "0")
      .minus(D(inv?.extraCharges?.storePaidRemaining ?? "0"))
      .clamp(0, Infinity);
    const goodsOwed = refundDueAfterReturn(
      {
        total: inv?.total,
        paidAmount: isDeliveryReversal
          ? goodsStorePaid.toFixed(2)
          : inv?.paidAmount,
        returnedTotal: inv?.returnedTotal,
      },
      goodsReturnValue.toString(),
    );
    const extraOwed = selectedExtraChargeLines.reduce(
      (acc, ch) => acc.plus(D(ch.storePaidRemaining)),
      D(0),
    );
    const componentOwed = round2(goodsOwed.plus(extraOwed));
    if (isWalkIn) {
      return round2(
        componentOwed.minus(deliveryFeeDeductionD).clamp(0, Infinity),
      );
    }
    const combinedOwed = refundDueAfterReturn(
      {
        total: inv?.combinedTotal ?? inv?.total,
        paidAmount: isDeliveryReversal
          ? inv?.refundablePaidAmount
          : (inv?.combinedPaidAmount ?? inv?.paidAmount),
        returnedTotal: inv?.combinedReturnedTotal ?? inv?.returnedTotal,
      },
      returnValue.toString(),
    );
    const baseOwed = combinedOwed.lt(componentOwed)
      ? round2(combinedOwed)
      : componentOwed;
    return round2(baseOwed.minus(deliveryFeeDeductionD).clamp(0, Infinity));
  }, [
    inv?.combinedTotal,
    inv?.total,
    inv?.combinedReturnedTotal,
    inv?.returnedTotal,
    inv?.combinedPaidAmount,
    inv?.paidAmount,
    inv?.refundablePaidAmount,
    inv?.extraCharges?.storePaidRemaining,
    isWalkIn,
    isDeliveryReversal,
    returnValue,
    goodsReturnValue,
    selectedExtraChargeLines,
    deliveryFeeDeductionD,
  ]);

  /** الوجه المقابل: ما يبقى على العميل بعد المرتجع (صفر إن صار دائنا). */
  const customerStillOwes = useMemo(() => {
    const effTotal = D(inv?.combinedTotal ?? inv?.total ?? "0");
    const effReturned = D(inv?.combinedReturnedTotal ?? inv?.returnedTotal ?? "0");
    const effPaid = D(inv?.combinedPaidAmount ?? inv?.paidAmount ?? "0");
    const netAfter = effTotal
      .minus(effReturned)
      .minus(returnValue)
      .plus(deliveryFeeDeductionD);
    const owes = netAfter.minus(effPaid);
    return owes.gt(0) ? owes : D(0);
  }, [
    inv?.combinedTotal,
    inv?.total,
    inv?.combinedReturnedTotal,
    inv?.returnedTotal,
    inv?.combinedPaidAmount,
    inv?.paidAmount,
    returnValue,
    deliveryFeeDeductionD,
  ]);

  /**
   * المبلغ المقترح للجميع هو الأقل من المستحق الفعلي ووعاء المقبوض. أمّا العابر فلا يحرره
   * الموظف: صفرٌ إن لم يُقبض شيء، والعربون وحده عند الإلغاء الكامل، لا قيمة الفاتورة.
   */
  const suggestedRefund = useMemo(
    () => (customerOwedBack.lt(railCap) ? customerOwedBack : railCap),
    [customerOwedBack, railCap],
  );

  const refundAmount = isWalkIn
    ? suggestedRefund.toFixed(2)
    : (manualAmount ??
      (suggestedRefund.gt(0) ? suggestedRefund.toFixed(2) : ""));

  const refundD = moneyInput(refundAmount);

  const hasIncompleteRefund =
    manualAmount !== null &&
    !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(refundAmount.trim());

  const overCap = refundD.gt(railCap);

  const selectedLines = useMemo(
    () =>
      Object.entries(qty)
        .map(([id, q]) => ({ invoiceItemId: Number(id), baseQuantity: q }))
        .filter((l) => l.baseQuantity > 0),
    [qty],
  );

  /** الكمّيات غير قابلة للتعديل في وضع الاعتماد: الخادم ينفّذ بنود الطلب لا إدخال المدير. */
  const qtyLocked = !!approvingRequestId;

  const isLocked =
    isDeadInvoiceStatus(inv?.status) &&
    !(inv?.status === "RETURNED" && Boolean(inv?.extraCharges?.hasRemaining));

  /** الطلب المعلّق على هذه الفاتورة (الحوكميّ أو القديم) — الخادم مصدرُه، لا اشتقاقٌ في الشاشة. */
  const pending = inv?.pendingRequest ?? null;

  const canWithdrawPending =
    !!pending?.isMine &&
    (pending.source === "CONTROL"
      ? withdrawControlPermission.allowed
      : withdrawLegacyPermission.allowed);
  return {
    returnValue,
    deliveryFeeDeductionD,
    pickedRail,
    method,
    shiftId,
    cardReference,
    usesTreasury,
    options,
    visibleRefundOptions,
    activeOption,
    railCap,
    customerOwedBack,
    customerStillOwes,
    suggestedRefund,
    refundAmount,
    refundD,
    hasIncompleteRefund,
    overCap,
    selectedLines,
    selectedExtraChargeLines,
    hasSelectedExtraCharges,
    goodsReturnValue,
    extraReturnValue,
    qtyLocked,
    isLocked,
    pending,
    canWithdrawPending,
  };
}
