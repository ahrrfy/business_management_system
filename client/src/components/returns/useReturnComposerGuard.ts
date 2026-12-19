import { useMemo } from "react";
import type Decimal from "decimal.js";
import { D, fmt } from "@/lib/money";
import { evaluateRefundOperationalDecision } from "@shared/operationalDecision";
import { ReturnComposerProps } from "./returnComposerTypes";
import type { useReturnComposerState } from "./useReturnComposerState";
import type { useReturnComposerSettlement } from "./useReturnComposerSettlement";

export function canExecuteReturnDirectly(params: {
  meData: { id?: number; role?: string; isOwner?: boolean } | null | undefined;
  directAllowed: boolean;
  inv: ReturnType<typeof useReturnComposerState>["inv"];
  method: "CASH" | "CARD";
  refundD: Decimal;
  approvingRequestId?: number | null;
}): boolean {
  const { meData, directAllowed, inv, method, refundD, approvingRequestId } = params;
  if (approvingRequestId) return true;
  if (
    meData?.isOwner === true ||
    meData?.role === "admin" ||
    inv?.directReturnPolicy?.canApproveUnlimited === true
  ) {
    return true;
  }
  if (!directAllowed || !inv) return false;
  const sourcePaidIqd = inv.sourcePaidAmountIqd ?? inv.paidAmount ?? "0";
  const policy = inv.directReturnPolicy;
  const needsCashShift = method === "CASH" && refundD.gt(0);
  const myShifts = (inv.refundShifts ?? []).filter((s) => s.isMine);
  const cashSourceReady = !needsCashShift || myShifts.length > 0;
  const drawerHasFunds =
    !needsCashShift ||
    myShifts.some((s) =>
      s.expectedCash != null
        ? D(s.expectedCash).gte(refundD)
        : (s as { sufficientForPool?: boolean }).sufficientForPool !== false,
    );
  const paidByMethod = inv.paidByMethod ?? [];
  const originalPaymentMethods = paidByMethod.map((p) => p.method);
  const originalPaymentAmounts =
    paidByMethod.length > 0
      ? Object.fromEntries(paidByMethod.map((p) => [p.method, p.amount]))
      : undefined;

  const decision = evaluateRefundOperationalDecision({
    operationAllowed: directAllowed,
    sameBranch: true,
    ownsTransaction: policy?.ownsTransaction,
    sameOpenShift: policy?.sameOpenShift,
    sameBusinessDay: policy?.sameBusinessDay,
    cashSourceReady,
    accountingPeriodOpen: true,
    hasDownstreamEffects: false,
    hasSourceDocument: true,
    refundAmountIqd: refundD.gt(0) ? refundD.toFixed(2) : "0.00",
    sourcePaidAmountIqd: sourcePaidIqd,
    maxRefundAmountIqd: policy ? policy.maxRefundAmountIqd : null,
    refundMethod: method,
    originalPaymentMethods,
    originalPaymentAmounts,
    drawerHasFunds,
    approvalOperation: "salesControl.requestReturn",
  });
  return decision.result === "DIRECT";
}

export function useReturnComposerGuard(
  ctx: Pick<
    ReturnType<typeof useReturnComposerState> &
      ReturnType<typeof useReturnComposerSettlement> &
      ReturnComposerProps,
    | "me"
    | "directReturnPermission"
    | "inv"
    | "method"
    | "refundRailPermission"
    | "executesImmediately"
    | "requestDetail"
    | "railState"
    | "reason"
    | "lockedLines"
    | "isWalkIn"
    | "returnValue"
    | "activeOption"
    | "railCap"
    | "refundD"
    | "hasIncompleteRefund"
    | "overCap"
    | "selectedLines"
    | "selectedExtraChargeLines"
    | "isLocked"
    | "pending"
    | "invoiceId"
    | "approvingRequestId"
  >,
) {
  const {
    me,
    directReturnPermission,
    inv,
    method,
    refundRailPermission,
    requestDetail,
    railState,
    reason,
    lockedLines,
    isWalkIn,
    returnValue,
    activeOption,
    railCap,
    refundD,
    hasIncompleteRefund,
    overCap,
    selectedLines,
    selectedExtraChargeLines,
    isLocked,
    pending,
    invoiceId,
    approvingRequestId,
  } = ctx;

  /**
   * مرتجعٌ بلا ردّ نقديّ (بلاغ المالك ١٨/٨) — فاتورةٌ لم يُقبض عليها دينار (آجلة/COD/عربونٌ
   * أقلّ) أو قيمةُ المرتجع تُغطّيها الذمّة: **لا مال يخرج**، فلا رافدَ ولا درجَ ولا مرجع.
   * الخادم يقبل هذا أصلاً (returnService: كتلة الردّ تُتخطّى عند صفر)، لكن الشاشة كانت تُعطّل
   * زرّ التأكيد كلّياً لأنّ كلا الرافدين «محجوب» حين يكون وعاء المقبوض صفراً — فيُقرأ ذلك
   * «النظام يجبرني على اختيار درجٍ لردّ نقودٍ لم تُقبض».
   */
  const noRefundNeeded = refundD.lte(0);

  const executesImmediately = useMemo(
    () =>
      canExecuteReturnDirectly({
        meData: me.data,
        directAllowed: directReturnPermission.allowed,
        inv,
        method,
        refundD,
        approvingRequestId,
      }),
    [
      me.data,
      directReturnPermission.allowed,
      inv,
      method,
      refundD,
      approvingRequestId,
    ],
  );

  const requiresExecutableRail = Boolean(
    approvingRequestId || executesImmediately,
  );

  /** سببُ تعطيل الحفظ — نصٌّ واحدٌ يُعرَض دائماً بدل رفضٍ متأخّر من الخادم. */
  const blockReason = useMemo(() => {
    if (hasIncompleteRefund)
      return "أكمل مبلغ الاسترداد أو اختر تقييد المرتجع بحساب العميل صراحةً.";
    if (isLocked)
      return "هذه الفاتورة مرتجعة/ملغاة — لا يمكن تسجيل مرتجع جديد.";
    if (
      approvingRequestId &&
      requestDetail.data &&
      requestDetail.data.invoiceId !== invoiceId
    ) {
      return "طلب المرتجع لا يعود إلى هذه الفاتورة — أُوقف الاعتماد حمايةً من تنفيذ طلب على مستند آخر.";
    }
    // لا اعتماد قبل أن تصل بنود الطلب — وإلّا اعتمد المدير على جدولٍ فارغ لا يمثّل ما سيُنفَّذ.
    if (approvingRequestId && !lockedLines)
      return "جارٍ تحميل بنود الطلب المطلوب اعتماده…";
    // طلبٌ معلّقٌ قائم ⇒ الخادم يرفض الثاني بالفهرس الفريد. نقولها هنا بدل خطأٍ خامّ بعد الملء.
    if (pending && !approvingRequestId) {
      return pending.isMine
        ? `طلبك #${pending.id} لم يُنفّذ؛ اسحبه من البطاقة أعلاه قبل إعداد طلب جديد.`
        : `على هذه الفاتورة طلبٌ معلّق #${pending.id} — راجعه من طلبات العمليات قبل إرسال طلبٍ جديد.`;
    }
    // The server preflight authorizes the selected drawer/treasury; a base-role check
    // here would reject owners and permitted alternative drawers before that decision.
    if (!selectedLines.length && !selectedExtraChargeLines.length)
      return "حدد كمية إرجاع واحدة أو أجرا إضافيا واحدا على الأقل.";
    if (isWalkIn && !returnValue.gt(0))
      return "قيمة المرتجع صفر؛ لا يمكن إنشاء تسوية نقدية لزبون عابر.";
    if (
      requiresExecutableRail &&
      !noRefundNeeded &&
      refundD.gt(0) &&
      !refundRailPermission.allowed
    ) {
      return "لا تملك صلاحية التحقق من مصدر ردّ المبلغ؛ يمكنك اعتماد المرتجعات التي لا تتطلب صرفاً فقط.";
    }
    // حجبُ الرافد يسري على ردٍّ **موجب** فقط — لا معنى لسقفٍ حين لا يخرج مال.
    if (!noRefundNeeded && activeOption?.blockedReason)
      return activeOption.blockedReason;
    if (overCap)
      return `المبلغ يتجاوز المسموح (${fmt(railCap.toFixed(2))} د.ع).`;
    // مالٌ يخرج ⇒ الرافدُ والدرجُ والمرجعُ من المنتقي الموحَّد (عند التنفيذ/الاعتماد الفعلي).
    if (!noRefundNeeded && refundD.gt(0)) {
      if (requiresExecutableRail) {
        if (railState == null || railState.loading)
          return "جارٍ التحقق من روافد الردّ والأدراج المفتوحة…";
        if (railState.error)
          return `تعذّر التحقق من روافد الردّ — ${railState.error}`;
        if (railState.blockReason) return railState.blockReason;
        if (!railState.selection) return "حدّد من أين يخرج المال.";
      } else if (railState?.blockReason) {
        return railState.blockReason;
      }
    }
    if (reason.trim().length < 3)
      return "اكتب سبب المرتجع (٣ أحرف على الأقل) لتوثيق الطلب.";
    return null;
  }, [
    hasIncompleteRefund,
    isLocked,
    pending,
    approvingRequestId,
    requiresExecutableRail,
    requestDetail.data,
    invoiceId,
    lockedLines,
    selectedLines.length,
    selectedExtraChargeLines.length,
    isWalkIn,
    returnValue,
    noRefundNeeded,
    refundRailPermission.allowed,
    activeOption?.blockedReason,
    overCap,
    railCap,
    refundD,
    railState,
    reason,
  ]);
  return { executesImmediately, noRefundNeeded, requiresExecutableRail, blockReason };
}
