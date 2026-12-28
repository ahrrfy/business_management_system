import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Banknote, CheckCircle2, CreditCard, Store, Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { newClientRequestId } from "@/lib/countQueue";
import { getDeviceCode } from "@/lib/offline/outbox";
import { printDeliveryFeeHeldReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { GOVERNORATES, deliveryFeeFor } from "@shared/governorates";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { isDeadInvoice } from "@shared/predicates";
import { resolvePermissions, type PermissionMap, type RoleKey } from "@shared/permissions";
import { InvoiceDispatchDialog, type DispatchableInvoice } from "@/components/delivery/InvoiceDispatchDialog";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

export interface SwitchableInvoice {
  id: number;
  invoiceNumber: string;
  branchId?: number | null;
  sourceType?: string | null;
  status?: string | null;
  total?: string | null;
  paidAmount?: string | null;
  returnedTotal?: string | null;
  paymentMode?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  customerAddress?: string | null;
  hasDelivery?: boolean | null;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  deliveryGovernorate?: string | null;
  plannedDeliveryFee?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | null;
  heldDeliveryFee?: string | null;
  consignmentStatus?: string | null;
}

const CARD_COLORS = {
  border: "var(--border)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  fg: "var(--foreground)",
  amber: "var(--sem-warn)",
  success: "var(--sem-pos)",
};

export function InvoiceDeliverySwitchDialog({
  invoice,
  open,
  onOpenChange,
  onCompleted,
}: {
  invoice: SwitchableInvoice | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompleted?: () => void;
}) {
  const utils = trpc.useUtils();
  const meQ = trpc.auth.me.useQuery();
  const trpcSales = trpc.sales as typeof trpc.sales & {
    invoiceFeeHeldPreflight?: typeof trpc.sales.invoiceFeeHeldPreflight;
  };
  const preflightQ = trpcSales?.invoiceFeeHeldPreflight?.useQuery
    ? trpcSales.invoiceFeeHeldPreflight.useQuery(
        { invoiceId: invoice?.id ?? 0 },
        { enabled: Boolean(open && invoice), staleTime: 0, retry: false },
      )
    : { data: undefined };

  const [hasDelivery, setHasDelivery] = useState(true);
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [deliveryPhone, setDeliveryPhone] = useState("");
  const [governorate, setGovernorate] = useState("");
  const [deliveryFee, setDeliveryFee] = useState("0.00");
  const [feeCollection, setFeeCollection] = useState<"COURIER" | "COUNTER" | "SHOP">("COURIER");
  const [tenderMethod, setTenderMethod] = useState<"CASH" | "CARD">("CASH");
  const [feeShiftId, setFeeShiftId] = useState<number | null>(null);
  const [cardRef, setCardRef] = useState("");
  const [extProof, setExtProof] = useState<{ attemptId: number; deviceId: string; fingerprint: string } | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [confirmFeeRefund, setConfirmFeeRefund] = useState(false);
  const [refundShiftId, setRefundShiftId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const sessionReqRef = useRef<string>(newClientRequestId());

  useEffect(() => {
    if (open && invoice) {
      sessionReqRef.current = newClientRequestId();
      setHasDelivery(Boolean(invoice.hasDelivery));
      setDeliveryAddress(invoice.deliveryAddress?.trim() || invoice.customerAddress?.trim() || "");
      setDeliveryPhone(invoice.deliveryPhone?.trim() || invoice.customerPhone?.trim() || invoice.contactPhone?.trim() || "");
      setGovernorate(invoice.deliveryGovernorate?.trim() || "");
      const initialFee = D(invoice.plannedDeliveryFee ?? 0).gt(0)
        ? D(invoice.plannedDeliveryFee!).toFixed(2)
        : D(invoice.deliveryWaivedAmount ?? 0).gt(0)
          ? D(invoice.deliveryWaivedAmount!).toFixed(2)
          : "0.00";
      setDeliveryFee(initialFee);
      setFeeCollection(
        invoice.deliveryFree && D(invoice.heldDeliveryFee ?? 0).lte(0)
          ? "SHOP"
          : (invoice.deliveryFeeCollection ?? "COURIER"),
      );
      setTenderMethod("CASH");
      setFeeShiftId(null);
      setRefundShiftId(null);
      setCardRef("");
      setExtProof(null);
      setExtError(null);
      setConfirmFeeRefund(false);
      setReason("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, invoice?.id]);

  const openShifts = preflightQ.data?.openShifts ?? [];
  useEffect(() => {
    if (openShifts.length === 1) {
      setFeeShiftId(openShifts[0]!.shiftId);
      setRefundShiftId(openShifts[0]!.shiftId);
    } else if (openShifts.length > 1) {
      const ownShift = openShifts.find((s) => s.userId === meQ.data?.id);
      if (ownShift && feeShiftId == null) setFeeShiftId(ownShift.shiftId);
      if (ownShift && refundShiftId == null) setRefundShiftId(ownShift.shiftId);
    }
  }, [open, invoice?.id, openShifts.length, meQ.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const initExtM = trpc.sales.initiateExternalPayment.useMutation();
  const confirmExtM = trpc.sales.confirmExternalPayment.useMutation();
  const switchMut = trpc.sales.switchDeliveryMethod.useMutation({
    onSuccess: async (res) => {
      if (D(res.collectedFee).gt(0) && res.receiptId != null && invoice) {
        const usedShift = openShifts.find((s) => s.shiftId === feeShiftId);
        await printDeliveryFeeHeldReceipt({
          receiptNumber: `DLV-FEE-${res.receiptId}`,
          documentNumber: res.invoiceNumber,
          documentKind: "INVOICE",
          customerName: invoice.customerName || invoice.contactName || null,
          recipientPhone: res.deliveryPhone || invoice.customerPhone || null,
          deliveryAddress: res.deliveryAddress,
          deliveryGovernorate: res.deliveryGovernorate,
          amount: res.collectedFee,
          paymentMethod: tenderMethod,
          paymentReference: tenderMethod === "CARD" ? cardRef.trim() || null : null,
          cashBucket: tenderMethod === "CASH" ? "DRAWER" : null,
          shiftId: tenderMethod === "CASH" ? feeShiftId : null,
          cashierName: usedShift?.userName ?? meQ.data?.name ?? null,
          collectedAt: new Date(),
        }).catch(() => {});
      }
      notify.ok(
        res.hasDelivery ? "تم تحديث خطة توصيل الفاتورة" : "تم تحويل الفاتورة إلى استلام مباشر بالفرع",
        D(res.refundedFee).gt(0)
          ? `تم رد أمانة أجرة التوصيل بقيمة ${fmt(res.refundedFee)} د.ع`
          : res.pendingRefundReceiptId != null
            ? "تم تسجيل طلب رد أمانة الأجرة غير النقدية للمراجعة"
            : undefined,
      );
      await Promise.all([
        utils.sales.invalidate(),
        utils.delivery.invalidate(),
        utils.reception.invalidate(),
        utils.workOrders.invalidate(),
        utils.printPos.invalidate(),
      ]);
      onCompleted?.();
      onOpenChange(false);
    },
    onError: (e) => notify.err("تعذّر تحديث التوصيل", e.message),
  });

  if (!invoice) return null;

  const canWaive = canUserWaiveDeliveryFee(meQ.data);
  const branchId = preflightQ.data?.branchId ?? invoice.branchId ?? null;
  const heldFeeD = round2(D(preflightQ.data?.net ?? invoice.heldDeliveryFee ?? 0));
  const targetFeeD = hasDelivery && moneyInput(deliveryFee).isPositive() ? round2(moneyInput(deliveryFee)) : D(0);

  const collectDeltaD =
    hasDelivery && feeCollection === "COUNTER" && targetFeeD.gt(heldFeeD)
      ? round2(targetFeeD.minus(heldFeeD))
      : D(0);
  const needFeeCollect = collectDeltaD.gt(0);

  const refundAmountD =
    (!hasDelivery || feeCollection !== "COUNTER") && heldFeeD.gt(0)
      ? heldFeeD
      : hasDelivery && feeCollection === "COUNTER" && targetFeeD.lt(heldFeeD)
        ? round2(heldFeeD.minus(targetFeeD))
        : D(0);
  const needsRefundConfirm = refundAmountD.gt(0);

  const cardFingerprint =
    branchId != null && needFeeCollect
      ? `${branchId}|CARD|${collectDeltaD.toFixed(2)}|${cardRef.trim().toUpperCase()}`
      : "";
  const cardConfirmed =
    tenderMethod === "CARD" &&
    needFeeCollect &&
    extProof != null &&
    extProof.fingerprint === cardFingerprint;

  const extConfirmPending = initExtM.isPending || confirmExtM.isPending;

  const handleConfirmExternal = async () => {
    setExtError(null);
    if (branchId == null || !needFeeCollect || !cardRef.trim()) return;
    try {
      const deviceId = await getDeviceCode();
      const amt = collectDeltaD.toFixed(2);
      const init = await initExtM.mutateAsync({
        branchId: Number(branchId),
        channel: "SALES_COLLECTION",
        method: "CARD",
        amount: amt,
        reference: cardRef.trim(),
        requestId: `${sessionReqRef.current}:CARD:${amt}`,
        deviceId,
      });
      await confirmExtM.mutateAsync({
        branchId: Number(branchId),
        channel: "SALES_COLLECTION",
        attemptId: init.attemptId,
        deviceId,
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

  const handleSubmit = () => {
    if (hasDelivery && !deliveryAddress.trim()) {
      notify.err("عنوان التوصيل مطلوب عند تفعيل التوصيل");
      return;
    }
    if (hasDelivery && feeCollection === "COUNTER" && targetFeeD.lte(0)) {
      notify.err("أدخِل أجرة توصيل أكبر من صفر عند التحصيل في الاستقبال");
      return;
    }
    if (needFeeCollect && tenderMethod === "CASH" && openShifts.length > 1 && feeShiftId == null) {
      notify.err("اختر الوردية المستلمة لأمانة الأجرة");
      return;
    }
    if (needFeeCollect && tenderMethod === "CARD" && !cardConfirmed) {
      notify.err("أكّد نجاح الدفع بالبطاقة أولاً");
      return;
    }
    if (needsRefundConfirm && !confirmFeeRefund) {
      notify.err("أكّد ردّ أمانة أجرة التوصيل للزبون أولاً");
      return;
    }
    const resolvedCollectShift = feeShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : null);
    const resolvedRefundShift = refundShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : null);

    switchMut.mutate({
      invoiceId: invoice.id,
      hasDelivery,
      deliveryAddress: hasDelivery ? deliveryAddress.trim() : null,
      deliveryPhone: hasDelivery ? deliveryPhone.trim() || null : null,
      governorate: hasDelivery ? governorate.trim() || null : null,
      deliveryFee: hasDelivery ? targetFeeD.toFixed(2) : "0.00",
      deliveryFeeCollection: hasDelivery ? feeCollection : "COURIER",
      deliveryFeeTender: needFeeCollect
        ? tenderMethod === "CASH"
          ? {
              method: "CASH",
              shiftId: resolvedCollectShift,
              channel: "SALES_COLLECTION",
            }
          : {
              method: "CARD",
              reference: cardRef.trim(),
              externalPaymentAttemptId: extProof?.attemptId ?? null,
              externalPaymentDeviceId: extProof?.deviceId ?? null,
              channel: "SALES_COLLECTION",
            }
        : null,
      confirmFeeRefund: needsRefundConfirm ? confirmFeeRefund : undefined,
      refundShiftId: needsRefundConfirm ? resolvedRefundShift : null,
      reason: reason.trim() || null,
      clientRequestId: sessionReqRef.current,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Truck className="size-5 text-primary" />
            تحويل / تعديل طريقة التوصيل — {invoice.invoiceNumber}
          </DialogTitle>
          <DialogDescription>
            تحويل الفاتورة قبل الإرسال بين الاستلام المباشر والتوصيل مع تسوية أمانة الأجرة إن وُجدت دون تعديل إجمالي الفاتورة.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {heldFeeD.gt(0) && (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-2.5 text-xs font-semibold flex items-center justify-between">
              <span>أمانة أجرة التوصيل المقبوضة حالياً:</span>
              <span className="font-mono font-bold text-primary">{fmt(heldFeeD.toFixed(2))} د.ع</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setHasDelivery(false);
                setConfirmFeeRefund(false);
              }}
              className={cn(
                "flex items-center justify-center gap-2 rounded-lg border py-2.5 text-xs font-bold transition-colors",
                !hasDelivery
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card hover:bg-muted",
              )}
            >
              <Store className="size-4" />
              استلام مباشر بالفرع
            </button>
            <button
              type="button"
              onClick={() => {
                setHasDelivery(true);
                setConfirmFeeRefund(false);
              }}
              className={cn(
                "flex items-center justify-center gap-2 rounded-lg border py-2.5 text-xs font-bold transition-colors",
                hasDelivery
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card hover:bg-muted",
              )}
            >
              <Truck className="size-4" />
              توصيل عبر مندوب
            </button>
          </div>

          {hasDelivery && (
            <div className="space-y-3 rounded-lg border bg-muted/20 p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="switch-gov" className="text-xs font-bold mb-1 block">
                    المحافظة
                  </Label>
                  <AppSelect
                    id="switch-gov"
                    value={governorate}
                    onValueChange={(value) => {
                      setGovernorate(value);
                      if (value && moneyInput(deliveryFee).lte(0)) {
                        const quote = deliveryFeeFor(value);
                        if (quote > 0) setDeliveryFee(D(quote).toFixed(2));
                      }
                    }}
                    aria-label="المحافظة"
                  >
                    <option value="">اختر المحافظة (اختياري)</option>
                    {GOVERNORATES.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </AppSelect>
                </div>
                <div>
                  <Label htmlFor="switch-fee" className="text-xs font-bold mb-1 block">
                    أجرة التوصيل (د.ع)
                  </Label>
                  <MoneyInput
                    id="switch-fee"
                    value={deliveryFee}
                    onChange={(v) => {
                      setDeliveryFee(v);
                      setExtProof(null);
                      setConfirmFeeRefund(false);
                    }}
                  />
                </div>
              </div>

              <div>
                <Label htmlFor="switch-phone" className="text-xs font-bold mb-1 block">
                  هاتف المستلم
                </Label>
                <IntlPhoneInput
                  id="switch-phone"
                  value={deliveryPhone}
                  onChange={setDeliveryPhone}
                  placeholder="07xxxxxxxxx"
                />
              </div>

              <div>
                <Label htmlFor="switch-address" className="text-xs font-bold mb-1 block">
                  عنوان التوصيل *
                </Label>
                <Input
                  id="switch-address"
                  value={deliveryAddress}
                  onChange={(e) => setDeliveryAddress(e.target.value)}
                  placeholder="الحي / الشارع / أقرب نقطة دالة"
                />
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-bold block">تحصيل أجرة التوصيل</Label>
                <div className="grid grid-cols-3 gap-1.5">
                  {(["COURIER", "COUNTER", "SHOP"] as const).map((mode) => {
                    const disabled = mode === "SHOP" && !canWaive && invoice.deliveryFree !== true;
                    const label =
                      mode === "COURIER"
                        ? "المندوب من الزبون"
                        : mode === "COUNTER"
                          ? "مقبوضة بالاستقبال"
                          : "على المكتبة";
                    return (
                      <button
                        key={mode}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          setFeeCollection(mode);
                          setConfirmFeeRefund(false);
                          setExtProof(null);
                        }}
                        className={cn(
                          "rounded-md border px-2 py-2 text-2xs font-bold transition-colors",
                          feeCollection === mode
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card hover:bg-muted",
                          disabled && "opacity-40 cursor-not-allowed",
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {needFeeCollect && (
                <div className="space-y-2.5 rounded-lg border border-primary/30 bg-card p-3">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span>تحصيل فرق الأمانة المطلوب الآن:</span>
                    <span className="font-mono text-primary">{fmt(collectDeltaD.toFixed(2))} د.ع</span>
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
                          : "border-border bg-card hover:bg-muted",
                      )}
                    >
                      <Banknote className="size-3.5" />
                      نقداً (CASH)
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
                          : "border-border bg-card hover:bg-muted",
                      )}
                    >
                      <CreditCard className="size-3.5" />
                      بطاقة (CARD)
                    </button>
                  </div>

                  {tenderMethod === "CASH" && openShifts.length > 1 && (
                    <div className="space-y-1">
                      <Label htmlFor="switch-collect-shift" className="text-xs font-bold">
                        الوردية المستلمة لأمانة الأجرة
                      </Label>
                      <AppSelect
                        id="switch-collect-shift"
                        aria-label="الوردية المستلمة لأمانة الأجرة"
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
                    <p className="text-2xs text-muted-foreground flex items-center gap-1">
                      <CheckCircle2 className="size-3.5 text-[var(--sem-pos)]" />
                      الدرج المستلم: {openShifts[0]!.userName} — وردية #{openShifts[0]!.shiftId}
                    </p>
                  )}

                  {tenderMethod === "CARD" && (
                    <div className="space-y-1.5">
                      <PaymentReferenceField
                        inputId="switch-fee-card-ref"
                        value={cardRef}
                        onChange={setCardRef}
                        method="CARD"
                        confirmed={cardConfirmed}
                        confirming={extConfirmPending}
                        onConfirm={() => void handleConfirmExternal()}
                        colors={CARD_COLORS}
                      />
                      {extError && <p className="text-xs font-semibold text-destructive">{extError}</p>}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {needsRefundConfirm && (
            <div className="space-y-2 rounded-lg border border-amber-400/50 bg-amber-500/10 p-3 text-xs">
              <div className="flex items-start gap-2 font-semibold text-amber-900 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
                <span>
                  سيتم رد أمانة أجرة توصيل بقيمة{" "}
                  <span className="font-mono font-bold">{fmt(refundAmountD.toFixed(2))} د.ع</span>{" "}
                  للزبون عند الحفظ.
                </span>
              </div>
              {openShifts.length > 1 && (
                <div className="space-y-1">
                  <Label htmlFor="switch-refund-shift" className="text-xs font-bold">
                    الوردية الصارفة للرد (إن كانت الأمانة نقدية)
                  </Label>
                  <AppSelect
                    id="switch-refund-shift"
                    aria-label="الوردية الصارفة للرد"
                    value={refundShiftId != null ? String(refundShiftId) : ""}
                    onValueChange={(v) => setRefundShiftId(v ? Number(v) : null)}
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
              <label className="flex items-center gap-2 font-bold cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmFeeRefund}
                  onChange={(e) => setConfirmFeeRefund(e.target.checked)}
                />
                <span>أؤكد تسليم/معالجة رد أمانة الأجرة بقيمة {fmt(refundAmountD.toFixed(2))} د.ع</span>
              </label>
            </div>
          )}

          <div>
            <Label htmlFor="switch-reason" className="text-xs font-bold mb-1 block">
              سبب التعديل (اختياري)
            </Label>
            <Input
              id="switch-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: طلب الزبون التوصيل للمنزل"
            />
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            disabled={switchMut.isPending}
            onClick={() => onOpenChange(false)}
          >
            إلغاء
          </Button>
          <Button
            disabled={
              switchMut.isPending ||
              extConfirmPending ||
              (needFeeCollect && tenderMethod === "CARD" && !cardConfirmed) ||
              (needsRefundConfirm && !confirmFeeRefund)
            }
            onClick={handleSubmit}
          >
            {switchMut.isPending ? "جارٍ الحفظ…" : "حفظ التغيير"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function canSwitchInvoiceDelivery(
  user: { role?: string | null; isOwner?: boolean | null; permissionsOverride?: unknown } | null | undefined,
  inv: {
    status?: string | null;
    sourceType?: string | null;
    shiftType?: string | null;
    consignmentNumber?: string | null;
    consignmentStatus?: string | null;
  } | null | undefined,
): boolean {
  if (!user || !inv) return false;
  if (
    isDeadInvoice(inv.status ?? "") ||
    inv.sourceType === "ONLINE" ||
    ((inv.consignmentNumber || inv.consignmentStatus) &&
      inv.consignmentStatus !== "CANCELLED" &&
      inv.consignmentStatus !== "RETURNED")
  ) {
    return false;
  }
  const role = user.role as RoleKey | undefined;
  if (!role) return false;
  if (role === "admin" || user.isOwner) return true;
  const ov = (user.permissionsOverride ?? undefined) as PermissionMap | undefined;
  const map = resolvePermissions(role, ov);
  const prodOk = map.products === "READ" || map.products === "FULL";
  if (!prodOk) return false;
  if (map.sales === "FULL") return true;
  return (
    map.workorders === "FULL" &&
    (inv.sourceType === "WORKORDER" ||
      inv.shiftType === "RECEPTION" ||
      inv.shiftType === "PRINT_SERVICES")
  );
}

export function toDispatchableInvoice(
  inv: (SwitchableInvoice & { deliveryFee?: string | number | null; governorate?: string | null }) | null,
): DispatchableInvoice | null {
  if (!inv) return null;
  return {
    id: inv.id,
    branchId: inv.branchId,
    invoiceNumber: inv.invoiceNumber,
    total: inv.total ?? "0",
    paidAmount: inv.paidAmount,
    returnedTotal: inv.returnedTotal,
    paymentMode: inv.paymentMode,
    customerName: inv.customerName ?? inv.contactName,
    customerPhone: inv.deliveryPhone ?? inv.customerPhone ?? inv.contactPhone,
    deliveryAddress: inv.deliveryAddress ?? inv.customerAddress,
    governorate: inv.deliveryGovernorate ?? inv.governorate ?? null,
    deliveryFee: inv.deliveryFee ?? null,
    plannedDeliveryFee: inv.plannedDeliveryFee ?? null,
    deliveryFeeCollection: inv.deliveryFeeCollection ?? null,
    deliveryFree: inv.deliveryFree ?? false,
    deliveryWaivedAmount: inv.deliveryWaivedAmount ?? null,
    heldDeliveryFee: inv.heldDeliveryFee ?? null,
  };
}

export function InvoiceDeliveryDialogs({
  dispatchInvoice,
  onDispatchOpenChange,
  switchInvoice,
  onSwitchOpenChange,
  onCompleted,
}: {
  dispatchInvoice: (SwitchableInvoice & { deliveryFee?: string | number | null; governorate?: string | null }) | null;
  onDispatchOpenChange: (open: boolean) => void;
  switchInvoice: SwitchableInvoice | null;
  onSwitchOpenChange: (open: boolean) => void;
  onCompleted?: () => void;
}) {
  return (
    <>
      <InvoiceDispatchDialog
        open={dispatchInvoice != null}
        onOpenChange={onDispatchOpenChange}
        invoice={toDispatchableInvoice(dispatchInvoice)}
        onCompleted={onCompleted}
      />
      <InvoiceDeliverySwitchDialog
        invoice={switchInvoice}
        open={switchInvoice != null}
        onOpenChange={onSwitchOpenChange}
        onCompleted={onCompleted}
      />
    </>
  );
}

export function InvoiceDeliveryPlanCard({
  inv,
}: {
  inv: Pick<
    SwitchableInvoice,
    | "hasDelivery"
    | "deliveryAddress"
    | "deliveryPhone"
    | "deliveryGovernorate"
    | "plannedDeliveryFee"
    | "deliveryFeeCollection"
    | "heldDeliveryFee"
  >;
}) {
  const {
    hasDelivery,
    deliveryAddress,
    deliveryPhone,
    deliveryGovernorate,
    plannedDeliveryFee,
    deliveryFeeCollection,
    heldDeliveryFee,
  } = inv;
  if (!hasDelivery) return null;
  const colLabel =
    deliveryFeeCollection === "COUNTER"
      ? "مقبوضة بالاستقبال (أمانة)"
      : deliveryFeeCollection === "SHOP"
        ? "على حساب المكتبة"
        : "المندوب من الزبون";
  return (
    <div className="rounded-lg border bg-card p-3 space-y-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-bold text-foreground">
          <Truck className="size-4 text-primary" />
          خطة توصيل الفاتورة
        </span>
        <span className="rounded bg-primary/10 px-2 py-0.5 font-semibold text-primary">
          {colLabel}
        </span>
      </div>
      <div className="grid gap-1 sm:grid-cols-2 text-muted-foreground">
        {deliveryGovernorate && <div>المحافظة: <span className="text-foreground font-medium">{deliveryGovernorate}</span></div>}
        {deliveryPhone && <div>الهاتف: <span dir="ltr" className="text-foreground font-mono">{deliveryPhone}</span></div>}
        {deliveryAddress && <div className="sm:col-span-2">العنوان: <span className="text-foreground font-medium">{deliveryAddress}</span></div>}
        <div>أجرة التوصيل: <span dir="ltr" className="text-foreground font-mono font-bold">{fmt(D(plannedDeliveryFee ?? 0).toFixed(2))} د.ع</span></div>
        {D(heldDeliveryFee ?? 0).gt(0) && (
          <div>أمانة مقبوضة: <span dir="ltr" className="text-[var(--sem-pos)] font-mono font-bold">{fmt(D(heldDeliveryFee!).toFixed(2))} د.ع</span></div>
        )}
      </div>
    </div>
  );
}
