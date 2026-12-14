import { useOperationPermission } from "@/hooks/useOperationPermission";
import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type RefundRailPickerState } from "@/components/ui/RefundRailPicker";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { D, round2 } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { ReturnComposerProps } from "./returnComposerTypes";

export function useReturnComposerState(props: ReturnComposerProps) {
  const {
    invoiceId,
    initialMode,
    approvingRequestId,
    scannedBarcode,
    onBarcodeHandled,
    onDone,
    deductDeliveryFee: rawDeductDeliveryFee,
    footer,
  } = props;
  const deductDeliveryFee = Boolean(rawDeductDeliveryFee);

  const queryClient = useQueryClient();

  const detail = trpc.returns.getInvoice.useQuery(
    { invoiceId },
    { enabled: invoiceId > 0 },
  );

  /** التنفيذ المباشر تفويض مستقل؛ الخادم يحوّل تجاوز السقف/الوردية/اليوم إلى طلب اعتماد. */
  const me = trpc.auth.me.useQuery();

  const operationPermission = useOperationPermission(
    approvingRequestId ? "returns.approveRequest" : "returns.create",
  );

  const directReturnPermission = useOperationPermission("returns.create");

  const refundRailPermission = useOperationPermission("refundRails.preflight");

  const withdrawControlPermission = useOperationPermission(
    "salesControl.withdraw",
  );

  const withdrawLegacyPermission = useOperationPermission(
    "returns.withdrawRequest",
  );

  const preloadedInv = detail.data;
  const executesImmediately =
    me.data?.isOwner === true ||
    me.data?.role === "admin" ||
    preloadedInv?.directReturnPolicy?.canApproveUnlimited === true ||
    (directReturnPermission.allowed &&
      preloadedInv != null &&
      (Number(preloadedInv.sourcePaidAmountIqd ?? preloadedInv.paidAmount ?? 0) <= 0 ||
        ((preloadedInv.refundShifts ?? []).some((s) => s.isMine) &&
          (preloadedInv.directReturnPolicy == null ||
            preloadedInv.directReturnPolicy.maxRefundAmountIqd == null ||
            Number(preloadedInv.directReturnPolicy.maxRefundAmountIqd) > 0))));

  /**
   * ⭐ في وضع الاعتماد نُحمّل **بنود الطلب** — هي التي سينفّذها الخادم، لا ما يُدخله المدير.
   * كان الجدول يُفتَح فارغاً فيُدخل المدير كمّياتٍ يُقسم بها حوارُ التأكيد ثمّ يتجاهلها
   * `approveRequest` (يقرأ `linesJson`). مراجعٌ لا يرى ما يراجعه ليس مراجعاً.
   */
  const requestDetail = trpc.returns.getRequest.useQuery(
    { requestId: approvingRequestId ?? 0 },
    { enabled: !!approvingRequestId && approvingRequestId > 0 },
  );

  const [qty, setQty] = useState<Record<number, number>>({});
  const [selectedExtraIds, setSelectedExtraIds] = useState<Record<number, boolean>>({});
  const [lockedExtraAmountsById, setLockedExtraAmountsById] = useState<Record<number, string>>({});

  const [fastBarcode, setFastBarcode] = useState("");

  const [restock, setRestock] = useState(true);

  const [manualAmount, setManualAmount] = useState<string | null>(null);

  /**
   * **حالةُ منتقي الروافد الموحَّد** — الرافدُ والدرجُ ومرجعُ البطاقة وسببُ الحجب، كلُّها من
   * الخادم (`refundRails.preflight` بنوع `SALE_RETURN` والمبلغ المطلوب). كانت الشاشة تحمل
   * `rail`/`shiftId`/`cardReference` وقائمةَ أدراجٍ محلّية وقاموسَ تسمياتٍ خاصّاً بها.
   */
  const [railState, setRailState] = useState<RefundRailPickerState | null>(
    null,
  );

  const [reason, setReason] = useState("");

  const [error, setError] = useState("");

  const [done, setDone] = useState("");

  // idempotency: مفتاحٌ ثابتٌ للمحاولة، يتجدّد عند تبديل الفاتورة وبعد كل نجاح — نقرةٌ مزدوجة
  // أو إعادة إرسالٍ على شبكةٍ متذبذبة لا تُنشئ مرتجعاً ثانياً ولا تُخرج النقد مرّتين.
  const [clientRequestId, setClientRequestId] = useState(() =>
    crypto.randomUUID(),
  );

  // تبديل الفاتورة يصفّر كل قرارٍ سابق (وإلّا سُجّل مرتجعٌ بكميّات فاتورةٍ أخرى).
  useEffect(() => {
    setQty({});
    setSelectedExtraIds({});
    setLockedExtraAmountsById({});
    setFastBarcode("");
    setRestock(true);
    setManualAmount(null);
    setRailState(null);
    setReason("");
    setError("");
    setDone("");
    setClientRequestId(crypto.randomUUID());
  }, [invoiceId]);

  useEffect(() => {
    setManualAmount(null);
  }, [deductDeliveryFee]);

  /** بنود الطلب المعلَّق (وضع الاعتماد) — مصدر الحقيقة للكمّيات، تُقفَل ضدّ التعديل. */
  const lockedLines = approvingRequestId
    ? (requestDetail.data?.lines ?? null)
    : null;
  const extraQtyLocked = Boolean(
    approvingRequestId && requestDetail.data?.hasExplicitExtraSelection,
  );

  // تُملأ الكمّيات وبنود الأجور الإضافية من الطلب عند وصولها، فتحسب الشاشة (القيمة/السقف/الحوار) على ما سيُنفَّذ.
  useEffect(() => {
    if (!lockedLines || !requestDetail.data) return;
    const next: Record<number, number> = {};
    for (const l of lockedLines) next[l.invoiceItemId] = l.baseQuantity;
    setQty(next);
    if (requestDetail.data.hasExplicitExtraSelection) {
      const nextExtra: Record<number, boolean> = {};
      const nextExtraAmounts: Record<number, string> = {};
      for (const ch of requestDetail.data.extraChargeLines ?? []) {
        nextExtra[ch.chargeId] = true;
        if (ch.amount != null) {
          const prev = nextExtraAmounts[ch.chargeId];
          nextExtraAmounts[ch.chargeId] = prev
            ? round2(D(prev).plus(D(ch.amount))).toFixed(2)
            : round2(D(ch.amount)).toFixed(2);
        }
      }
      setSelectedExtraIds(nextExtra);
      setLockedExtraAmountsById(nextExtraAmounts);
    } else if (detail.data?.extraCharges?.hasRemaining) {
      setLockedExtraAmountsById({});
      // طلب قديم بصيغة مصفوفة لم يسجّل اختيار الأجور صراحةً: إن كان الطلب لكامل الأصناف المتبقّية نفعّل الأجور افتراضياً ونتركها مفتوحة لقرار المدير.
      const remainingGoods = (detail.data.items ?? []).filter((it) => it.remaining > 0);
      const isFullGoodsRequest =
        remainingGoods.length > 0 &&
        remainingGoods.every((it) => (next[it.invoiceItemId] ?? 0) >= it.remaining);
      if (isFullGoodsRequest) {
        const nextExtra: Record<number, boolean> = {};
        for (const ch of detail.data.extraCharges.lines) {
          if (Number(ch.remainingAmount) > 0) nextExtra[ch.chargeId] = true;
        }
        setSelectedExtraIds(nextExtra);
      }
    }
    setReason(requestDetail.data.reason);
  }, [lockedLines, requestDetail.data, detail.data?.id]);

  const inv = detail.data;

  const isWalkIn = !!inv?.walkInResolutionPolicy;

  const isDeliveryReversal =
    !!inv?.walkInResolutionPolicy?.deliveryCustodyReversal;

  const items = inv?.items ?? [];
  const extraChargeItems = inv?.extraCharges?.lines ?? [];
  const hasRemainingExtraCharges = Boolean(inv?.extraCharges?.hasRemaining);

  function toggleExtraCharge(chargeId: number) {
    setSelectedExtraIds((prev) => ({
      ...prev,
      [chargeId]: !prev[chargeId],
    }));
    setManualAmount(null);
    setError("");
    setDone("");
  }

  function fillAllExtraCharges() {
    const next: Record<number, boolean> = {};
    for (const ch of extraChargeItems) {
      if (Number(ch.remainingAmount) > 0) {
        next[ch.chargeId] = true;
      }
    }
    setSelectedExtraIds(next);
  }

  useEffect(() => {
    if (
      initialMode !== "FULL" ||
      approvingRequestId ||
      !inv ||
      (isDeadInvoiceStatus(inv.status) &&
        !(inv.status === "RETURNED" && Boolean(inv.extraCharges?.hasRemaining)))
    ) {
      return;
    }
    const eligible = inv.items.filter((it) => it.remaining > 0);
    const eligibleExtras = (inv.extraCharges?.lines ?? []).filter(
      (ch) => Number(ch.remainingAmount) > 0,
    );
    if (eligible.length === 0 && eligibleExtras.length === 0) return;
    const next: Record<number, number> = {};
    for (const it of eligible) {
      next[it.invoiceItemId] = it.remaining;
    }
    const nextExtras: Record<number, boolean> = {};
    for (const ch of eligibleExtras) {
      nextExtras[ch.chargeId] = true;
    }
    setQty(next);
    setSelectedExtraIds(nextExtras);
    setReason((prev) => prev.trim() || "إرجاع كامل الفاتورة");
  }, [initialMode, approvingRequestId, inv?.id, inv?.status, inv?.extraCharges?.hasRemaining]);

  const itemsById = useMemo(
    () => new Map((inv?.items ?? []).map((item) => [item.invoiceItemId, item])),
    [inv?.items],
  );
  return {
    invoiceId,
    initialMode,
    approvingRequestId,
    scannedBarcode,
    onBarcodeHandled,
    onDone,
    deductDeliveryFee,
    footer,
    queryClient,
    detail,
    me,
    operationPermission,
    directReturnPermission,
    refundRailPermission,
    withdrawControlPermission,
    withdrawLegacyPermission,
    executesImmediately,
    requestDetail,
    qty,
    setQty,
    selectedExtraIds,
    setSelectedExtraIds,
    lockedExtraAmountsById,
    toggleExtraCharge,
    fillAllExtraCharges,
    fastBarcode,
    setFastBarcode,
    restock,
    setRestock,
    manualAmount,
    setManualAmount,
    railState,
    setRailState,
    reason,
    setReason,
    error,
    setError,
    done,
    setDone,
    clientRequestId,
    setClientRequestId,
    lockedLines,
    extraQtyLocked,
    inv,
    isWalkIn,
    isDeliveryReversal,
    items,
    extraChargeItems,
    hasRemainingExtraCharges,
    itemsById,
  };
}
