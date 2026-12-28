/**
 * ReclassifyDeliveryDialog — حوار «تغيير طريقة التسليم» (استلام مباشر ⇄ توصيل)
 * مع التحصيل الذري الفوري لأمانة أجرة التوصيل بالكاونتر (نقدي مع منتقي الوردية / بطاقة عبر إثبات ثنائي)
 * وحارس الطلب الموحّد (قبض أجرة التوصيل مرّة واحدة فقط على المستند الحامل).
 */
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Banknote, CreditCard, Store, Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import {
  ManagerApprovalDialog,
  type ManagerApprovalInput,
} from "@/components/reception/ManagerApprovalDialog";
import { ACTION_LABELS } from "@shared/actionLabels";
import { GOVERNORATES, deliveryFeeFor } from "@shared/governorates";
import { D, fmt, round2 } from "@/lib/money";
import { newClientRequestId } from "@/lib/countQueue";
import { getDeviceCode } from "@/lib/offline/outbox";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

export interface ReclassifyOrder {
  id: number;
  version?: number | null;
  orderNumber: string;
  title: string;
  hasDelivery?: boolean | null;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  governorate?: string | null;
  deliveryCost?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
  customerName?: string | null;
  customerPhone?: string | null;
  siblings?: { total: number; draftNumber?: string | null } | null;
}

export interface ReclassifyDeliveryFeeTender {
  method: "CASH" | "CARD";
  shiftId?: number | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  channel?: "PRINT_POS" | "SALES_COLLECTION";
}

export interface ReclassifyPayload {
  expectedVersion?: number;
  clientRequestId?: string;
  hasDelivery: boolean;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  governorate?: string | null;
  deliveryRegionId?: number | null;
  deliveryCost?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
  deliveryFeeTender?: ReclassifyDeliveryFeeTender | null;
  confirmFeeRefund?: boolean;
  refundShiftId?: number | null;
  managerApproval?: ManagerApprovalInput;
}

const CARD_COLORS = {
  border: "var(--border)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  fg: "var(--foreground)",
  amber: "var(--sem-warn)",
  success: "var(--sem-pos)",
};

export function ReclassifyDeliveryDialog({
  order,
  pending,
  onClose,
  onConfirm,
}: {
  order: ReclassifyOrder | null;
  pending: boolean;
  onClose: () => void;
  onConfirm: (payload: ReclassifyPayload) => void;
}) {
  const [hasDelivery, setHasDelivery] = useState(false);
  const [address, setAddress] = useState("");
  const [phone, setPhone] = useState("");
  const [governorate, setGovernorate] = useState("");
  const [cost, setCost] = useState("0");
  const [feeCollection, setFeeCollection] = useState<"COURIER" | "COUNTER" | "SHOP">("COURIER");
  const [paymentMode, setPaymentMode] = useState<"PREPAID" | "COD" | "CREDIT">("PREPAID");
  const [tenderMethod, setTenderMethod] = useState<"CASH" | "CARD">("CASH");
  const [feeShiftId, setFeeShiftId] = useState<number | null>(null);
  const [cardRef, setCardRef] = useState("");
  const [extProof, setExtProof] = useState<{
    attemptId: number;
    deviceId: string;
    fingerprint: string;
  } | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [confirmRefund, setConfirmRefund] = useState(false);
  const [refundShiftId, setRefundShiftId] = useState<number | null>(null);
  const [showManagerApproval, setShowManagerApproval] = useState(false);
  const sessionReqRef = useRef<string>(newClientRequestId());

  const meQ = trpc.auth.me.useQuery();
  const initiateExtM = trpc.reception.initiateExternalPayment.useMutation();
  const confirmExtM = trpc.reception.confirmExternalPayment.useMutation();

  const feeHeldQ = trpc.workOrders.deliveryFeeHeld.useQuery(
    { workOrderId: order?.id ?? 0 },
    { enabled: !!order, staleTime: 0 },
  );
  const heldNet = Number(feeHeldQ.data?.net ?? "0");
  const heldCashNet = Number(feeHeldQ.data?.cashNet ?? feeHeldQ.data?.net ?? "0");
  const branchId = feeHeldQ.data?.branchId ?? null;
  const openShifts = feeHeldQ.data?.openShifts ?? [];
  const siblingFeeHolder = feeHeldQ.data?.siblingFeeHolder ?? null;
  const siblingsTotal = Math.max(order?.siblings?.total ?? 1, feeHeldQ.data?.siblingsTotal ?? 1);

  useEffect(() => {
    if (order) {
      sessionReqRef.current = newClientRequestId();
      setHasDelivery(!!order.hasDelivery);
      setAddress(order.deliveryAddress ?? "");
      setPhone(order.deliveryPhone ?? order.customerPhone ?? "");
      setGovernorate(order.governorate ?? "");
      setCost(order.deliveryCost ?? "0");
      setFeeCollection(order.deliveryFeeCollection ?? "COURIER");
      setPaymentMode(order.paymentMode ?? (order.hasDelivery ? "COD" : "PREPAID"));
      setTenderMethod("CASH");
      setFeeShiftId(null);
      setCardRef("");
      setExtProof(null);
      setExtError(null);
      setConfirmRefund(false);
      setRefundShiftId(null);
      setShowManagerApproval(false);
    }
  }, [order?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (openShifts.length === 1) {
      setFeeShiftId(openShifts[0]!.shiftId);
      setRefundShiftId(openShifts[0]!.shiftId);
    } else if (openShifts.length > 1 && feeShiftId == null) {
      const ownShift = openShifts.find(
        (s) => s.userId === meQ.data?.id && s.shiftType === "RECEPTION",
      );
      if (ownShift) setFeeShiftId(ownShift.shiftId);
    }
  }, [openShifts.length, meQ.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!order) return null;

  const costD = round2(D(cost || "0"));
  const heldNetD = round2(D(heldNet));
  const counterBlockedBySibling = siblingFeeHolder != null && heldNetD.lte(0);
  const feeDeltaD =
    hasDelivery && feeCollection === "COUNTER" && !counterBlockedBySibling && costD.gt(heldNetD)
      ? round2(costD.minus(heldNetD))
      : D(0);
  const feeExcessD =
    hasDelivery && feeCollection === "COUNTER" && costD.lt(heldNetD)
      ? round2(heldNetD.minus(costD))
      : D(0);
  const needCollectFee = feeDeltaD.gt(0);
  const mustRefundFee =
    heldNetD.gt(0) &&
    (!hasDelivery || feeCollection !== "COUNTER" || feeExcessD.gt(0));
  const refundAmountD = !hasDelivery || feeCollection !== "COUNTER" ? heldNetD : feeExcessD;

  const needCollectShiftPick = needCollectFee && tenderMethod === "CASH" && openShifts.length > 1;
  const needRefundShiftPick = mustRefundFee && heldCashNet > 0 && openShifts.length > 1;
  const requiresManagerApproval =
    mustRefundFee && heldCashNet > 0 && Boolean(feeHeldQ.data?.requiresManagerApproval);

  const cardFingerprint =
    branchId != null && feeDeltaD.gt(0)
      ? `${branchId}|CARD|${feeDeltaD.toFixed(2)}|${cardRef.trim().toUpperCase()}`
      : "";
  const cardConfirmed =
    tenderMethod === "CARD" &&
    feeDeltaD.gt(0) &&
    extProof != null &&
    extProof.fingerprint === cardFingerprint;

  const originalHasDelivery = !!order.hasDelivery;
  const originalCost = order.deliveryCost ?? "0";
  const priceMayHaveChanged =
    hasDelivery !== originalHasDelivery || (hasDelivery && cost !== originalCost);

  const handleConfirmExternal = async () => {
    setExtError(null);
    if (branchId == null || !feeDeltaD.gt(0) || !cardRef.trim()) return;
    try {
      const deviceId = await getDeviceCode();
      const amt = feeDeltaD.toFixed(2);
      const init = await initiateExtM.mutateAsync({
        branchId: Number(branchId),
        method: "CARD",
        channel: "PRINT_POS",
        amount: amt,
        reference: cardRef.trim(),
        requestId: `${sessionReqRef.current}:CARD:${amt}`,
        deviceId,
      });
      await confirmExtM.mutateAsync({
        branchId: Number(branchId),
        attemptId: init.attemptId,
        deviceId,
        channel: "PRINT_POS",
      });
      setExtProof({
        attemptId: init.attemptId,
        deviceId,
        fingerprint: `${branchId}|CARD|${amt}|${cardRef.trim().toUpperCase()}`,
      });
    } catch (err) {
      setExtError(err instanceof Error ? err.message : "تعذّر تأكيد الدفع بالبطاقة");
    }
  };

  const buildPayload = (approval?: ManagerApprovalInput): ReclassifyPayload => {
    const resolvedCashShiftId =
      feeShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : null);
    const tenderPayload: ReclassifyDeliveryFeeTender | undefined = needCollectFee
      ? tenderMethod === "CASH"
        ? {
            method: "CASH",
            shiftId: resolvedCashShiftId,
            channel: "PRINT_POS",
          }
        : {
            method: "CARD",
            reference: cardRef.trim(),
            externalPaymentAttemptId: extProof?.attemptId ?? null,
            externalPaymentDeviceId: extProof?.deviceId ?? null,
            channel: "PRINT_POS",
          }
      : undefined;

    return {
      ...(order.version ? { expectedVersion: Number(order.version) } : {}),
      clientRequestId: sessionReqRef.current,
      hasDelivery,
      deliveryAddress: hasDelivery ? address.trim() : null,
      deliveryPhone: hasDelivery ? (phone.trim() || null) : null,
      governorate: hasDelivery ? (governorate || null) : null,
      deliveryRegionId: hasDelivery ? undefined : null,
      deliveryCost: hasDelivery ? cost || "0" : "0",
      deliveryFeeCollection: hasDelivery ? feeCollection : "COURIER",
      paymentMode: hasDelivery ? paymentMode : (paymentMode === "COD" ? "PREPAID" : paymentMode),
      ...(tenderPayload ? { deliveryFeeTender: tenderPayload } : {}),
      confirmFeeRefund: mustRefundFee ? true : undefined,
      refundShiftId:
        mustRefundFee && heldCashNet > 0
          ? (refundShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : undefined))
          : undefined,
      ...(approval ? { managerApproval: approval } : {}),
    };
  };

  const submit = () => {
    if (hasDelivery && !address.trim()) {
      notify.err("عنوان التوصيل مطلوب عند تفعيل التوصيل");
      return;
    }
    if (hasDelivery && feeCollection === "COUNTER") {
      if (counterBlockedBySibling) {
        notify.err("أمانة أجرة التوصيل محصّلة مسبقاً على المستند الرئيسي للطلب الموحّد");
        return;
      }
      if (!costD.gt(0)) {
        notify.err("أجرة التوصيل يجب أن تكون أكبر من صفر عند تحصيلها بالكاونتر");
        return;
      }
      if (needCollectShiftPick && feeShiftId == null) {
        notify.err("اختر الوردية المستلمة لأجرة التوصيل");
        return;
      }
      if (needCollectFee && tenderMethod === "CARD" && !cardConfirmed) {
        notify.err("أكّد نجاح الدفع بالبطاقة أولاً");
        return;
      }
    }
    if (mustRefundFee && !confirmRefund) {
      notify.err("أكّد تسليم أمانة الأجرة للزبون أولاً");
      return;
    }
    if (needRefundShiftPick && refundShiftId == null) {
      notify.err("اختر درج الرد النقدي");
      return;
    }
    if (requiresManagerApproval) {
      setShowManagerApproval(true);
      return;
    }
    onConfirm(buildPayload());
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl bg-card p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-1 text-lg font-extrabold">تغيير طريقة التسليم</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          {order.orderNumber} — {order.title}
        </p>

        <div className="mb-4 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setHasDelivery(false)}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-lg border-2 py-2.5 text-sm font-bold transition-colors",
              !hasDelivery
                ? "border-primary bg-primary/10 text-primary"
                : "border-transparent bg-muted text-muted-foreground hover:bg-muted/70",
            )}
          >
            <Store aria-hidden className="size-4" /> استلام مباشر
          </button>
          <button
            type="button"
            onClick={() => setHasDelivery(true)}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-lg border-2 py-2.5 text-sm font-bold transition-colors",
              hasDelivery
                ? "border-primary bg-primary/10 text-primary"
                : "border-transparent bg-muted text-muted-foreground hover:bg-muted/70",
            )}
          >
            <Truck aria-hidden className="size-4" /> توصيل
          </button>
        </div>

        {hasDelivery && siblingsTotal > 1 && (
          <div
            role="status"
            className={cn(
              "mb-3 rounded-lg border p-2.5 text-xs font-medium",
              siblingFeeHolder
                ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                : "border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] text-[var(--sem-info)]",
            )}
          >
            {siblingFeeHolder ? (
              <span>
                طلب موحّد ({siblingsTotal} أوامر): أمانة أجرة التوصيل (
                <b className="tabular-nums" dir="ltr">{fmt(siblingFeeHolder.heldNet)}</b> د.ع)
                محصّلة مسبقاً على المستند الرئيسي{" "}
                <b dir="ltr">{siblingFeeHolder.documentNumber}</b> — لا تتكرر الأجرة على هذا الأمر الشقيق.
              </span>
            ) : (
              <span>
                طلب موحّد ({siblingsTotal} أوامر) — تُقبض أمانة أجرة التوصيل مرّةً واحدة فقط على المستند الحامل للتوصيل.
              </span>
            )}
          </div>
        )}

        {hasDelivery && (
          <div className="mb-3 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="reclassify-gov">المحافظة</Label>
                <AppSelect
                  id="reclassify-gov"
                  value={governorate}
                  onValueChange={(value) => {
                    setGovernorate(value);
                    if (value && D(cost || "0").lte(0)) {
                      const quote = deliveryFeeFor(value);
                      if (quote > 0) setCost(D(quote).toFixed(2));
                    }
                  }}
                >
                  <option value="">اختر المحافظة (اختياري)</option>
                  {GOVERNORATES.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div className="space-y-1">
                <Label>هاتف المستلم</Label>
                <IntlPhoneInput value={phone} onChange={setPhone} ariaLabel="هاتف المستلم" />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="reclassify-address">عنوان التوصيل</Label>
              <Input
                id="reclassify-address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="العنوان التفصيلي"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>أجرة التوصيل</Label>
                <MoneyInput value={cost} onChange={setCost} ariaLabel="أجرة التوصيل" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="reclassify-payment-mode">نمط سداد الطلب</Label>
                <AppSelect
                  id="reclassify-payment-mode"
                  value={paymentMode}
                  onValueChange={(v) => setPaymentMode(v as "PREPAID" | "COD" | "CREDIT")}
                >
                  <option value="COD">دفع عند الاستلام (COD)</option>
                  <option value="PREPAID">مدفوع مسبقاً</option>
                  <option value="CREDIT">آجل على حساب العميل</option>
                </AppSelect>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="reclassify-fee-collection">مَن يتحمّل / يقبض الأجرة؟</Label>
              <AppSelect
                id="reclassify-fee-collection"
                value={feeCollection}
                onValueChange={(v) => {
                  setFeeCollection(v as "COURIER" | "COUNTER" | "SHOP");
                  setExtProof(null);
                  setExtError(null);
                }}
              >
                <option value="COURIER">يدفعها الزبون للمندوب</option>
                <option value="COUNTER" disabled={counterBlockedBySibling}>
                  {heldNetD.gt(0)
                    ? `مقبوضة بالكاونتر (المقبوض حالياً: ${fmt(heldNetD.toFixed(2))} د.ع)`
                    : counterBlockedBySibling
                      ? "يدفعها الزبون الآن بالكاونتر (محصّلة على المستند الشقيق)"
                      : "يدفعها الزبون الآن بالكاونتر"}
                </option>
                <option value="SHOP">توصيل مجاني (على المكتبة)</option>
              </AppSelect>
            </div>
          </div>
        )}

        {needCollectFee && (
          <div className="mb-4 space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3">
            <div className="flex items-center justify-between text-xs font-bold">
              <span>{heldNetD.gt(0) ? "فرق أمانة الأجرة المطلوب قبضه الآن:" : "أمانة الأجرة المطلوب قبضها الآن:"}</span>
              <span dir="ltr" className="text-sm font-black tabular-nums text-primary">
                {fmt(feeDeltaD.toFixed(2))} د.ع
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setTenderMethod("CASH");
                  setExtError(null);
                }}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold transition-colors",
                  tenderMethod === "CASH"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                <Banknote aria-hidden className="size-3.5" /> نقداً (CASH)
              </button>
              <button
                type="button"
                onClick={() => {
                  setTenderMethod("CARD");
                  setExtError(null);
                }}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold transition-colors",
                  tenderMethod === "CARD"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                <CreditCard aria-hidden className="size-3.5" /> بطاقة (CARD)
              </button>
            </div>

            {tenderMethod === "CASH" && openShifts.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="reclassify-collect-shift" className="text-xs font-bold">
                  الوردية المستلمة لأجرة التوصيل
                </Label>
                <AppSelect
                  id="reclassify-collect-shift"
                  aria-label="الوردية المستلمة لأجرة التوصيل"
                  value={feeShiftId != null ? String(feeShiftId) : ""}
                  onValueChange={(v) => setFeeShiftId(v ? Number(v) : null)}
                >
                  <option value="">اختر الوردية...</option>
                  {openShifts.map((sh) => (
                    <option key={sh.shiftId} value={String(sh.shiftId)}>
                      {sh.userName} — وردية #{sh.shiftId}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}

            {tenderMethod === "CASH" && openShifts.length === 1 && (
              <p className="text-2xs text-muted-foreground">
                الدرج المستلم: {openShifts[0]!.userName} — وردية #{openShifts[0]!.shiftId}
              </p>
            )}

            {tenderMethod === "CARD" && (
              <div className="space-y-1.5">
                <PaymentReferenceField
                  inputId="reclassify-fee-card-ref"
                  value={cardRef}
                  onChange={setCardRef}
                  method="CARD"
                  confirmed={cardConfirmed}
                  confirming={initiateExtM.isPending || confirmExtM.isPending}
                  onConfirm={() => void handleConfirmExternal()}
                  colors={CARD_COLORS}
                />
                {extError && <p className="text-xs font-semibold text-destructive">{extError}</p>}
              </div>
            )}
          </div>
        )}

        {priceMayHaveChanged && (
          <p className="mb-4 flex items-start gap-1.5 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs text-[var(--sem-warn)]">
            <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>
              هذا التغيير لا يُعدِّل سعر بيع الأمر تلقائياً — راجع السعر مع العميل إن استلزم فرق التوصيل تعديلاً.
            </span>
          </p>
        )}

        {mustRefundFee && (
          <div className="mb-4 space-y-2.5 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3">
            <p className="flex items-start gap-1.5 text-xs text-[var(--sem-warn)]">
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                على هذا الطلب أمانة أجرة توصيل{" "}
                <b className="tabular-nums" dir="ltr">
                  {fmt(refundAmountD.toFixed(2))}
                </b>{" "}
                د.ع ستُردّ للزبون عند الحفظ. <b>سلّمها للزبون.</b>
              </span>
            </p>
            {needRefundShiftPick && (
              <div className="space-y-1">
                <Label className="text-xs text-[var(--sem-warn)]">
                  أكثر من درجٍ مفتوح — من أيّ درجٍ يخرج النقد؟
                </Label>
                <AppSelect
                  aria-label="درج رد الامانة النقدي"
                  className="h-9 w-full text-xs font-bold"
                  value={refundShiftId != null ? String(refundShiftId) : ""}
                  onValueChange={(val) => setRefundShiftId(val ? Number(val) : null)}
                >
                  <option value="">اختر الدرج...</option>
                  {openShifts.map((sh) => (
                    <option key={sh.shiftId} value={String(sh.shiftId)}>
                      {sh.userName} — وردية #{sh.shiftId}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            <label className="flex items-center gap-2 text-xs font-bold text-[var(--sem-warn)]">
              <input
                type="checkbox"
                checked={confirmRefund}
                onChange={(e) => setConfirmRefund(e.target.checked)}
                className="size-4 accent-amber-600"
                aria-label="تأكيد تسليم أمانة الأجرة للزبون"
              />
              سلّمتُ مبلغ الأمانة للزبون
            </label>
          </div>
        )}

        <div className="flex gap-2.5">
          <Button variant="outline" className="flex-1" onClick={onClose} disabled={pending}>
            إلغاء
          </Button>
          <Button
            className="flex-1"
            onClick={submit}
            disabled={
              pending ||
              (mustRefundFee && !confirmRefund) ||
              (needCollectFee && tenderMethod === "CARD" && !cardConfirmed)
            }
          >
            {pending ? ACTION_LABELS.saving : needCollectFee ? "قبض الأجرة وحفظ" : "حفظ"}
          </Button>
        </div>
      </div>
      {showManagerApproval && (
        <ManagerApprovalDialog
          title="اعتماد مدير — رد امانة اجرة التوصيل"
          description="رد امانة الاجرة النقدية عبر وردية اخرى او بعد اغلاق وردية القبض يتطلب اعتماد مدير مختلف."
          onCancel={() => setShowManagerApproval(false)}
          onApprove={(approval) => {
            setShowManagerApproval(false);
            onConfirm(buildPayload(approval));
          }}
        />
      )}
    </div>
  );
}
