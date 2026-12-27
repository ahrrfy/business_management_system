import { useEffect, useState } from "react";
import { Banknote, PlusCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { RefundRail } from "@shared/refundRail";
import { D, fmtAr, round2 } from "@/lib/money";
import { newClientRequestId } from "@/lib/countQueue";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

const EXTRA_CHARGE_PRESETS = [
  "رسوم تصميم وتعديل ملف",
  "تغليف وحماية إضافية",
  "قص وتشطيب خاص",
  "تجهيز مستعجل",
] as const;

export function WorkOrderDepositDialog({
  open,
  onOpenChange,
  workOrderId,
  orderNumber,
  version,
  salePrice,
  currentDeposit,
  openReceptionShifts,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workOrderId: number;
  orderNumber: string;
  version: number;
  salePrice: string;
  currentDeposit: string;
  openReceptionShifts: Array<{ id: number; userName: string | null; expectedCash: string | null }>;
  onSuccess: () => void;
}) {
  const [mode, setMode] = useState<"ADD" | "REFUND">("ADD");
  const [cashAmount, setCashAmount] = useState("");
  const [cardAmount, setCardAmount] = useState("");
  const [cardRef, setCardRef] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [refundRail, setRefundRail] = useState<RefundRail>("DRAWER");
  const [refundShiftId, setRefundShiftId] = useState<number | null>(
    openReceptionShifts.length === 1 ? openReceptionShifts[0]!.id : null,
  );
  const [refundReference, setRefundReference] = useState("");
  const [reason, setReason] = useState("");
  const controlPreflight = trpc.workOrders.controlPreflight.useQuery(
    { workOrderId },
    { enabled: open && workOrderId > 0 },
  );
  const cashDepAvailD = D(controlPreflight.data?.cashDepositNet ?? currentDeposit ?? "0");
  const cardDepAvailD = D(controlPreflight.data?.cardDepositNet ?? "0");
  const refundAmtD = D(refundAmount || "0");
  const cashRailInsufficientForDeposit =
    controlPreflight.data != null &&
    cardDepAvailD.gt(0) &&
    (cashDepAvailD.lte(0) || (refundAmtD.gt(0) && refundAmtD.gt(cashDepAvailD)));
  useEffect(() => {
    if (!open || !controlPreflight.data?.preferredDepositRefundRail) return;
    setRefundRail(controlPreflight.data.preferredDepositRefundRail as RefundRail);
  }, [open, controlPreflight.data?.preferredDepositRefundRail]);
  useEffect(() => {
    if (cashRailInsufficientForDeposit && (refundRail === "DRAWER" || refundRail === "TREASURY")) {
      setRefundRail("CARD");
    }
  }, [cashRailInsufficientForDeposit, refundRail]);

  const saleD = D(salePrice || "0");
  const depD = D(currentDeposit || "0");
  const maxAdd = round2(saleD.minus(depD).gt(0) ? saleD.minus(depD) : D(0));

  const addMut = trpc.workOrders.addDeposit.useMutation({
    onSuccess: () => {
      notify.ok("تمت إضافة العربون وتوثيق الإيصال بنجاح");
      onOpenChange(false);
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });
  const refundMut = trpc.workOrders.refundDepositPartial.useMutation({
    onSuccess: () => {
      notify.ok("تم رد الجزء المطلوب من العربون وتحديث رصيد الطلب");
      onOpenChange(false);
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  const busy = addMut.isPending || refundMut.isPending;

  const submitAdd = () => {
    const payments: Array<{ method: "CASH" | "CARD"; amount: string; reference?: string | null }> = [];
    const cD = D(cashAmount || "0");
    const kD = D(cardAmount || "0");
    if (cD.gt(0)) payments.push({ method: "CASH", amount: round2(cD).toFixed(2) });
    if (kD.gt(0)) {
      if (cardRef.trim().length < 2) {
        notify.err("أدخل رقم مرجع البطاقة لإضافة دفعة البطاقة");
        return;
      }
      payments.push({ method: "CARD", amount: round2(kD).toFixed(2), reference: cardRef.trim() });
    }
    if (payments.length === 0) {
      notify.err("أدخل مبلغاً نقدياً أو بالبطاقة (أو قسّم بينهما)");
      return;
    }
    const totalAdd = round2(cD.plus(kD));
    if (totalAdd.gt(maxAdd)) {
      notify.err(`إجمالي العربون الجديد يتجاوز المتبقي على سعر الطلب (${fmtAr(maxAdd.toFixed(2))} د.ع)`);
      return;
    }
    if (cD.gt(0) && openReceptionShifts.length > 1 && refundShiftId == null) {
      notify.err("اختر وردية الاستقبال التي سيُودَع فيها المبلغ النقدي");
      return;
    }
    const resolvedShiftId = cD.gt(0)
      ? (openReceptionShifts.length === 1 ? openReceptionShifts[0]!.id : refundShiftId)
      : (openReceptionShifts.length === 1 ? openReceptionShifts[0]!.id : null);
    addMut.mutate({
      workOrderId,
      expectedVersion: version,
      shiftId: resolvedShiftId,
      payments,
      reason: reason.trim() || undefined,
      clientRequestId: newClientRequestId(),
    });
  };

  const submitRefund = () => {
    const rD = D(refundAmount || "0");
    if (rD.lte(0) || rD.gt(depD)) {
      notify.err(`مبلغ الرد يجب أن يكون بين 1 و ${fmtAr(depD.toFixed(2))} د.ع`);
      return;
    }
    if (reason.trim().length < 3) {
      notify.err("اكتب سبب رد جزء من العربون (3 أحرف على الأقل)");
      return;
    }
    if (refundRail === "DRAWER" && refundShiftId == null && openReceptionShifts.length !== 1) {
      notify.err("اختر وردية الاستقبال التي سيُصرف منها المبلغ");
      return;
    }
    if (refundRail === "CARD" && refundReference.trim().length < 3) {
      notify.err("مرجع عملية البطاقة مطلوب للرد الإلكتروني");
      return;
    }
    refundMut.mutate({
      workOrderId,
      expectedVersion: version,
      amount: round2(rD).toFixed(2),
      refundRail,
      refundShiftId:
        refundRail === "DRAWER"
          ? (refundShiftId ?? (openReceptionShifts.length === 1 ? openReceptionShifts[0]!.id : null))
          : null,
      refundReference: refundRail === "CARD" ? refundReference.trim() : null,
      reason: reason.trim(),
      clientRequestId: newClientRequestId(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Banknote aria-hidden className="size-4" />
            إدارة عربون الطلب — {orderNumber}
          </DialogTitle>
          <DialogDescription>
            العربون الحالي: <strong dir="ltr">{fmtAr(depD.toFixed(2))}</strong> د.ع · المتاح للإضافة:{" "}
            <strong dir="ltr">{fmtAr(maxAdd.toFixed(2))}</strong> د.ع
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            variant={mode === "ADD" ? "default" : "outline"}
            size="sm"
            onClick={() => setMode("ADD")}
            disabled={busy}
          >
            <PlusCircle aria-hidden className="me-1 size-4" />
            إضافة عربون
          </Button>
          <Button
            type="button"
            variant={mode === "REFUND" ? "default" : "outline"}
            size="sm"
            onClick={() => setMode("REFUND")}
            disabled={busy || depD.lte(0)}
          >
            <RotateCcw aria-hidden className="me-1 size-4" />
            ردّ جزء من العربون
          </Button>
        </div>

        {mode === "ADD" ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>نقدي (د.ع)</Label>
                <MoneyInput value={cashAmount} onChange={setCashAmount} ariaLabel="مبلغ نقدي" />
              </div>
              <div className="space-y-1">
                <Label>بطاقة (د.ع)</Label>
                <MoneyInput value={cardAmount} onChange={setCardAmount} ariaLabel="مبلغ بطاقة" />
              </div>
            </div>
            {D(cashAmount || "0").gt(0) && openReceptionShifts.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="wo-dep-add-shift">وردية الاستقبال (للنقدي)</Label>
                <AppSelect
                  id="wo-dep-add-shift"
                  value={refundShiftId != null ? String(refundShiftId) : ""}
                  onValueChange={(v) => setRefundShiftId(v ? Number(v) : null)}
                >
                  <option value="">اختر الوردية...</option>
                  {openReceptionShifts.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.userName} — وردية #{s.id}
                      {s.expectedCash ? ` (${fmtAr(s.expectedCash)} د.ع)` : ""}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            {D(cardAmount || "0").gt(0) && (
              <div className="space-y-1">
                <Label htmlFor="wo-fin-card-ref">رقم مرجع البطاقة</Label>
                <Input id="wo-fin-card-ref" value={cardRef} onChange={(e) => setCardRef(e.target.value)} placeholder="مرجع جهاز الدفع" />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="wo-fin-add-note">ملاحظة (اختياري)</Label>
              <Input id="wo-fin-add-note" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="مثلاً: دفعة إضافية من العميل" />
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>مبلغ الرد (د.ع)</Label>
              <MoneyInput value={refundAmount} onChange={setRefundAmount} ariaLabel="مبلغ الرد الجزئي" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="wo-dep-refund-rail">مصدر الرد</Label>
              <AppSelect
                id="wo-dep-refund-rail"
                value={refundRail}
                onValueChange={(v) => setRefundRail(v as RefundRail)}
              >
                <option value="DRAWER" disabled={cashRailInsufficientForDeposit}>
                  درج الاستقبال المفتوح (نقدي){cashRailInsufficientForDeposit ? " — غير متاح لعربون البطاقة" : ""}
                </option>
                <option value="TREASURY" disabled={cashRailInsufficientForDeposit}>
                  الخزينة الإدارية (نقدي){cashRailInsufficientForDeposit ? " — غير متاح لعربون البطاقة" : ""}
                </option>
                <option value="CARD">بطاقة إلكترونية (بمرجع)</option>
              </AppSelect>
            </div>
            {refundRail === "DRAWER" && openReceptionShifts.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="wo-dep-refund-shift">وردية الاستقبال</Label>
                <AppSelect
                  id="wo-dep-refund-shift"
                  value={refundShiftId != null ? String(refundShiftId) : ""}
                  onValueChange={(v) => setRefundShiftId(v ? Number(v) : null)}
                >
                  <option value="">اختر الوردية...</option>
                  {openReceptionShifts.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.userName} — وردية #{s.id}
                      {s.expectedCash ? ` (${fmtAr(s.expectedCash)} د.ع)` : ""}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            {refundRail === "CARD" && (
              <div className="space-y-1">
                <Label htmlFor="wo-fin-refund-ref">مرجع عملية الرد على البطاقة</Label>
                <Input id="wo-fin-refund-ref" value={refundReference} onChange={(e) => setRefundReference(e.target.value)} placeholder="رقم المرجع البنكي" />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="wo-fin-refund-reason">سبب الرد الجزئي</Label>
              <Textarea id="wo-fin-refund-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="لماذا يُردّ هذا الجزء للعميل؟" />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            إلغاء
          </Button>
          <Button onClick={mode === "ADD" ? submitAdd : submitRefund} disabled={busy}>
            {busy ? ACTION_LABELS.saving : mode === "ADD" ? "تثبيت العربون" : "تنفيذ الرد الجزئي"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WorkOrderExtraChargeDialog({
  open,
  onOpenChange,
  workOrderId,
  orderNumber,
  hasCustomerOrInvoice,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workOrderId: number;
  orderNumber: string;
  hasCustomerOrInvoice: boolean;
  onSuccess: () => void;
}) {
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");

  const addCharge = trpc.workOrders.addExtraCharge.useMutation({
    onSuccess: () => {
      notify.ok("أُضيف الأجر الإضافي ورُبط بملف الطلب");
      setDescription("");
      setAmount("");
      onOpenChange(false);
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  const submit = () => {
    if (description.trim().length < 2) {
      notify.err("أدخل وصف الأجر الإضافي");
      return;
    }
    if (D(amount || "0").lte(0)) {
      notify.err("أدخل مبلغاً موجباً للأجر الإضافي");
      return;
    }
    addCharge.mutate({
      workOrderId,
      description: description.trim(),
      amount: round2(D(amount)).toFixed(2),
      clientRequestId: newClientRequestId(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!addCharge.isPending) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>إضافة أجر إضافي — {orderNumber}</DialogTitle>
          <DialogDescription>
            يُضاف الأجر الإضافي إلى إجمالي الطلب ويُحصَّل مع الفاتورة تلقائياً عند التسليم.
          </DialogDescription>
        </DialogHeader>

        {!hasCustomerOrInvoice ? (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs text-[var(--sem-warn)]">
            هذا الطلب مسجّل لزبون عابر بدون فاتورة بعد؛ اربط الطلب بعميل مسجّل من «تعديل الطلب» أولاً أو أضف الأجر أثناء التسليم.
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {EXTRA_CHARGE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setDescription(preset)}
                  className="rounded-full border bg-muted/40 px-2.5 py-1 text-xs hover:bg-muted"
                >
                  {preset}
                </button>
              ))}
            </div>
            <div className="space-y-1">
              <Label htmlFor="wo-fin-charge-desc">وصف الأجر الإضافي</Label>
              <Input id="wo-fin-charge-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="مثلاً: رسوم تصميم شعار" />
            </div>
            <div className="space-y-1">
              <Label>المبلغ (د.ع)</Label>
              <MoneyInput value={amount} onChange={setAmount} ariaLabel="مبلغ الأجر الإضافي" />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={addCharge.isPending}>
            إغلاق
          </Button>
          {hasCustomerOrInvoice && (
            <Button onClick={submit} disabled={addCharge.isPending}>
              {addCharge.isPending ? ACTION_LABELS.saving : "حفظ الأجر الإضافي"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
