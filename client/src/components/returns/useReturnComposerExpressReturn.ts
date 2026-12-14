import { confirm } from "@/lib/confirm";
import { D, fmt, round2 } from "@/lib/money";
import { computeReturnTotal } from "@/lib/returnTotal";
import { notify } from "@/lib/notify";
import { REFUND_RAIL_LABEL } from "@shared/refundRails";
import { refundDueAfterReturn } from "@shared/predicates/invoiceRemaining";

import { canExecuteReturnDirectly } from "./useReturnComposerGuard";
import type { ReturnComposerSubmissionContext } from "./returnComposerSubmissionTypes";
export function useReturnComposerExpressReturn(
  ctx: ReturnComposerSubmissionContext,
) {
  const {
    me,
    operationPermission,
    directReturnPermission,
    qty,
    setQty,
    selectedExtraIds,
    setSelectedExtraIds,
    extraChargeItems,
    restock,
    manualAmount,
    setManualAmount,
    railState,
    setRailState,
    reason,
    setReason,
    clientRequestId,
    inv,
    isWalkIn,
    isDeliveryReversal,
    deductDeliveryFee,
    items,
    pickedRail,
    method,
    shiftId,
    cardReference,
    usesTreasury,
    activeOption,
    approve,
    create,
    isLocked,
    pending,
    approvingRequestId,
  } = ctx;
  async function triggerExpressReturn() {
    if (!operationPermission.allowed || pending) {
      notify.err(
        !operationPermission.allowed
          ? operationPermission.reason
          : "يوجد طلب معلّق على الفاتورة؛ عالجه أولاً من البطاقة أعلاه.",
      );
      return;
    }
    if (isLocked) {
      notify.err("هذه الفاتورة مقفلة أو مرتجعة بالكامل.");
      return;
    }
    const eligible = items.filter((it) => it.remaining > 0);
    const eligibleExtras = extraChargeItems.filter((ch) =>
      D(ch.remainingAmount).gt(0),
    );
    if (!eligible.length && !eligibleExtras.length) {
      notify.err("لا توجد بنود أو أجور إضافية قابلة للإرجاع في هذه الفاتورة.");
      return;
    }

    const fullQty: Record<number, number> = {};
    for (const it of eligible) {
      fullQty[it.invoiceItemId] = it.remaining;
    }
    const fullExtras: Record<number, boolean> = {};
    for (const ch of eligibleExtras) {
      fullExtras[ch.chargeId] = true;
    }
    const changedToFullSelection =
      manualAmount !== null ||
      eligible.some((it) => qty[it.invoiceItemId] !== it.remaining) ||
      eligibleExtras.some((ch) => !selectedExtraIds[ch.chargeId]);
    setQty(fullQty);
    setSelectedExtraIds(fullExtras);
    if (changedToFullSelection) {
      setManualAmount(null);
      setRailState(null);
    }

    const effectiveReason =
      reason.trim() || "إرجاع كامل الفاتورة — تسوية سريعة";
    if (!reason.trim()) {
      setReason(effectiveReason);
    }

    const fullGoodsReturnValue = inv
      ? D(computeReturnTotal(inv.items, fullQty, inv))
      : D(0);
    const fullExtraReturnValue = eligibleExtras.reduce(
      (acc, ch) => acc.plus(D(ch.remainingAmount)),
      D(0),
    );
    const fullReturnValue = round2(
      fullGoodsReturnValue.plus(fullExtraReturnValue),
    );
    const eligibleFeeD = round2(
      D(inv?.eligibleDeliveryFeeDeduction ?? "0").clamp(0, Infinity),
    );
    const fullFeeDeductionD =
      deductDeliveryFee && fullGoodsReturnValue.gt(0)
        ? round2(
            eligibleFeeD.lt(fullGoodsReturnValue)
              ? eligibleFeeD
              : fullGoodsReturnValue,
          )
        : D(0);
    const fullNetReturnValueAfterFee = round2(
      fullReturnValue.minus(fullFeeDeductionD).clamp(0, Infinity),
    );
    const goodsStorePaid = D(inv?.refundablePaidAmount ?? "0")
      .minus(D(inv?.extraCharges?.storePaidRemaining ?? "0"))
      .clamp(0, Infinity);
    const fullGoodsOwedBack = refundDueAfterReturn(
      {
        total: inv?.total,
        paidAmount: isDeliveryReversal
          ? goodsStorePaid.toFixed(2)
          : inv?.paidAmount,
        returnedTotal: inv?.returnedTotal,
      },
      fullGoodsReturnValue.toString(),
    );
    const fullExtraOwedBack = eligibleExtras.reduce(
      (acc, ch) => acc.plus(D(ch.storePaidRemaining)),
      D(0),
    );
    const fullComponentOwedBack = round2(
      fullGoodsOwedBack.plus(fullExtraOwedBack),
    );
    const fullCombinedOwedBack = refundDueAfterReturn(
      {
        total: inv?.combinedTotal ?? inv?.total,
        paidAmount: isDeliveryReversal
          ? inv?.refundablePaidAmount
          : (inv?.combinedPaidAmount ?? inv?.paidAmount),
        returnedTotal: inv?.combinedReturnedTotal ?? inv?.returnedTotal,
      },
      fullReturnValue.toString(),
    );
    const rawFullCustomerOwedBack = isWalkIn
      ? fullComponentOwedBack
      : fullCombinedOwedBack.lt(fullComponentOwedBack)
        ? round2(fullCombinedOwedBack)
        : fullComponentOwedBack;
    const fullCustomerOwedBack = round2(
      rawFullCustomerOwedBack.minus(fullFeeDeductionD).clamp(0, Infinity),
    );
    const expressOptionPool =
      eligibleExtras.length > 0
        ? (inv?.combinedRefundOptions ?? inv?.refundOptions)
        : (inv?.goodsRefundOptions ?? inv?.refundOptions);
    const expressActiveOption =
      expressOptionPool?.find((o) => o.method === method) ?? activeOption;
    const expressOptionCap = D(expressActiveOption?.cap ?? "0");
    const fullRailCap = fullNetReturnValueAfterFee.lte(expressOptionCap)
      ? fullNetReturnValueAfterFee
      : expressOptionCap;
    const fullSuggestedRefund = fullCustomerOwedBack.lt(fullRailCap)
      ? fullCustomerOwedBack
      : fullRailCap;
    const fullRefundAmount = fullSuggestedRefund.gt(0)
      ? fullSuggestedRefund.toFixed(2)
      : "0.00";
    const fullRefundD = D(fullRefundAmount);
    const executesImmediately = canExecuteReturnDirectly({
      meData: me.data,
      directAllowed: directReturnPermission.allowed,
      inv,
      method,
      refundD: fullRefundD,
      approvingRequestId,
    });
    const requiresExecutableRail = Boolean(
      approvingRequestId || executesImmediately,
    );

    if (fullRefundD.gt(0) && requiresExecutableRail) {
      if (changedToFullSelection) {
        notify.info(
          "تم تجهيز كامل بنود الفاتورة وتحديث مصدر الصرف — اضغط التأكيد للتنفيذ الفوري.",
        );
        return;
      }
      const preparedAmount = railState?.preflight?.estimatedCashOut;
      const railPreparedForFullAmount =
        preparedAmount != null && D(preparedAmount).eq(fullRefundD);
      if (
        railState == null ||
        !railPreparedForFullAmount ||
        railState.loading
      ) {
        notify.info(
          "اختر مصدر ردّ المبلغ الظاهر، ثم اضغط الإرجاع الكامل مرةً أخرى.",
        );
        return;
      }
      if (railState.error) {
        notify.err(`تعذّر التحقق من مصدر الرد — ${railState.error}`);
        return;
      }
      if (railState.blockReason || !railState.selection) {
        notify.err(railState.blockReason ?? "حدّد من أين يخرج مبلغ الردّ.");
        return;
      }
    } else if (fullRefundD.gt(0) && railState?.blockReason) {
      notify.err(railState.blockReason);
      return;
    }

    const linesToSubmit = eligible.map((it) => ({
      invoiceItemId: it.invoiceItemId,
      baseQuantity: it.remaining,
    }));
    const extraLinesToSubmit =
      eligibleExtras.length > 0
        ? eligibleExtras.map((ch) => ({
            chargeId: ch.chargeId,
            amount: ch.remainingAmount,
          }))
        : undefined;

    const fullRefund =
      !isWalkIn && fullRefundD.gt(0)
        ? {
            amount: round2(fullRefundD).toFixed(2),
            method,
            ...(method === "CASH"
              ? {
                  cashBucket: usesTreasury ? ("TREASURY" as const) : ("DRAWER" as const),
                  ...(!usesTreasury && shiftId != null ? { shiftId } : {}),
                }
              : {}),
            ...(method === "CARD" && cardReference.trim()
              ? { reference: cardReference.trim() }
              : {}),
          }
        : undefined;

    const fullResolution = isWalkIn
      ? {
          kind: "IMMEDIATE_REFUND" as const,
          method,
          amount: round2(fullRefundD).toFixed(2),
          ...(method === "CASH" && fullRefundD.gt(0)
            ? {
                cashBucket: usesTreasury ? ("TREASURY" as const) : ("DRAWER" as const),
                ...(!usesTreasury && shiftId != null ? { shiftId } : {}),
              }
            : {}),
          ...(method === "CARD" && fullRefundD.gt(0) && cardReference.trim()
            ? { reference: cardReference.trim() }
            : {}),
          reason: effectiveReason,
          disposition: restock ? ("RESTOCK" as const) : ("DAMAGED" as const),
        }
      : undefined;

    const totalPieces = linesToSubmit.reduce((s, l) => s + l.baseQuantity, 0);
    const railLabel = pickedRail
      ? REFUND_RAIL_LABEL[pickedRail]
      : REFUND_RAIL_LABEL.DRAWER;
    const cashSource = usesTreasury ? "من خزينة الفرع" : "من الدرج المفتوح";
    const feeDeductionNote = fullFeeDeductionD.gt(0)
      ? ` (بعد استقطاع أجرة التوصيل ${fmt(fullFeeDeductionD.toFixed(2))} د.ع)`
      : "";
    const moneySentence = `${
      fullResolution
        ? fullRefundD.gt(0)
          ? `استرداد ${fmt(fullResolution.amount)} د.ع ${method === "CASH" ? `نقداً ${cashSource}` : `عبر ${railLabel}`}${isDeliveryReversal ? " وعكس عهدة التوصيل عن الباقي" : ""}`
          : isDeliveryReversal
            ? "بلا استرداد مالي، مع عكس عهدة التوصيل آلياً"
            : fullFeeDeductionD.gt(0)
              ? "بلا استرداد مالي؛ استُقطعت أجرة التوصيل من قيمة المرتجع"
              : "بلا استرداد مالي؛ لم يُقبض ما يستوجب الرد"
        : fullRefund
          ? `استرداد ${fmt(fullRefund.amount)} د.ع عبر ${railLabel}`
          : isDeliveryReversal
            ? "بلا إرجاع نقد، مع عكس عهدة التوصيل آلياً"
            : "بلا إرجاع نقد (تسوية ذمة العميل)"
    }${feeDeductionNote}`;

    const extraSummary =
      eligibleExtras.length > 0
        ? ` + أجور إضافية (${fmt(fullExtraReturnValue.toFixed(2))} د.ع)`
        : "";
    const scopeSummary =
      linesToSubmit.length > 0
        ? `${linesToSubmit.length} صنف · ${totalPieces} قطعة${extraSummary}`
        : `الأجور الإضافية المتبقية (${fmt(fullExtraReturnValue.toFixed(2))} د.ع)`;
    const confirmed = await confirm({
      variant: approvingRequestId || executesImmediately ? "danger" : "warning",
      title: approvingRequestId
        ? `اعتماد وتنفيذ الإرجاع الكامل للفاتورة ${inv?.invoiceNumber}`
        : executesImmediately
          ? `تنفيذ الإرجاع الكامل للفاتورة ${inv?.invoiceNumber} الآن`
          : `إرسال طلب إرجاع كامل للفاتورة ${inv?.invoiceNumber}`,
      description:
        approvingRequestId || executesImmediately
          ? `إرجاع كامل المتبقي (${scopeSummary}) — ${moneySentence}.`
          : `سيُرسل طلب إرجاع كامل المتبقي (${scopeSummary}) مع ${moneySentence}. لا تسلّم الزبون مالاً ولا تستلم البضاعة حتى يعتمد مراجعٌ مستقل الطلب.`,
      confirmText: approvingRequestId
        ? "اعتماد وتنفيذ فوراً"
        : executesImmediately
          ? "تنفيذ فوري مباشر"
          : "إرسال الطلب للاعتماد",
    });

    if (!confirmed) return;

    if (approvingRequestId) {
      approve.mutate({
        requestId: approvingRequestId,
        ...(extraLinesToSubmit ? { extraChargeLines: extraLinesToSubmit } : {}),
        ...(deductDeliveryFee ? { deductDeliveryFee: true } : {}),
        refund: fullRefund,
        resolution: fullResolution,
        ...(!isWalkIn ? { restock } : {}),
        clientRequestId,
      });
    } else if (inv) {
      create.mutate({
        invoiceId: inv.id,
        lines: linesToSubmit,
        ...(extraLinesToSubmit ? { extraChargeLines: extraLinesToSubmit } : {}),
        ...(deductDeliveryFee ? { deductDeliveryFee: true } : {}),
        refund: fullRefund,
        resolution: fullResolution,
        ...(!isWalkIn ? { restock } : {}),
        reason: effectiveReason,
        clientRequestId,
        directExecution: executesImmediately,
      });
    }
  }
  return { triggerExpressReturn };
}
