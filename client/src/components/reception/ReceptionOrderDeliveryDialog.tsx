import { useEffect, useState } from "react";
import { Truck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { isValidIqMobile, toLocalIqMobileDigits } from "@/components/form/PhoneDigitsInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { D, round2 } from "@/lib/money";
import {
  DELIVERY_FEE_COLLECTION_HINT_AR,
  DELIVERY_FEE_COLLECTION_LABEL_AR,
} from "@shared/deliveryFeeCollection";
import type { OrderDeliveryValue } from "./ReceptionTypes";

export interface ReceptionDeliveryPartyItem {
  id: number;
  name: string;
  partyType: "INDIVIDUAL" | "COMPANY";
  defaultFee?: string | null;
}

export function ReceptionOrderDeliveryDialog({
  open,
  value,
  parties,
  defaultRecipientName,
  defaultRecipientPhone,
  canWaiveShipping = true,
  freeShippingPromoName = null,
  onClose,
  onSave,
}: {
  open: boolean;
  value: OrderDeliveryValue | null;
  parties: ReceptionDeliveryPartyItem[];
  defaultRecipientName: string;
  defaultRecipientPhone: string;
  canWaiveShipping?: boolean;
  freeShippingPromoName?: string | null;
  onClose: () => void;
  onSave: (next: OrderDeliveryValue | null) => void;
}) {
  const isPromoFreeShipping = Boolean(freeShippingPromoName);
  const [partyId, setPartyId] = useState<string>(value?.partyId ? String(value.partyId) : "");
  const [fee, setFee] = useState<string>(value?.fee ?? "");
  const [feeCollection, setFeeCollection] = useState<"COURIER" | "COUNTER" | "SHOP">(
    isPromoFreeShipping ? "SHOP" : (value?.feeCollection ?? "COURIER"),
  );
  const [recipientName, setRecipientName] = useState<string>(
    value?.recipientName ?? defaultRecipientName ?? "",
  );
  const [recipientPhone, setRecipientPhone] = useState<string>(
    value?.recipientPhone ?? defaultRecipientPhone ?? "",
  );
  const [address, setAddress] = useState<string>(value?.address ?? "");
  const [externalTrackingRef, setExternalTrackingRef] = useState<string>(
    value?.externalTrackingRef ?? "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPartyId(value?.partyId ? String(value.partyId) : "");
    setFee(value?.fee ?? "");
    setFeeCollection(isPromoFreeShipping ? "SHOP" : (value?.feeCollection ?? "COURIER"));
    setRecipientName(value?.recipientName ?? defaultRecipientName ?? "");
    setRecipientPhone(value?.recipientPhone ?? defaultRecipientPhone ?? "");
    setAddress(value?.address ?? "");
    setExternalTrackingRef(value?.externalTrackingRef ?? "");
    setValidationError(null);
  }, [open, value, defaultRecipientName, defaultRecipientPhone, isPromoFreeShipping]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const selectedParty = parties.find((p) => Number(p.id) === Number(partyId)) ?? null;

  function handlePartyChange(nextId: string) {
    setPartyId(nextId);
    setValidationError(null);
    const matched = parties.find((p) => Number(p.id) === Number(nextId));
    if (matched?.defaultFee && (!fee || D(fee).lte(0))) {
      setFee(round2(D(matched.defaultFee)).toFixed(2));
    }
  }

  function handleConfirm() {
    const pid = Number(partyId);
    const hasParty = Number.isInteger(pid) && pid > 0 && Boolean(selectedParty);
    if (!hasParty && feeCollection !== "COUNTER") {
      setValidationError("اختر جهة التوصيل او المندوب اولا.");
      return;
    }
    if (!recipientName.trim()) {
      setValidationError("اكتب اسم المستلم اولا.");
      return;
    }
    if (!isValidIqMobile(toLocalIqMobileDigits(recipientPhone.trim()))) {
      setValidationError("اكتب رقم هاتف المستلم الصحيح (11 رقما تبدأ بـ 07).");
      return;
    }
    if (!address.trim()) {
      setValidationError("اكتب عنوان التوصيل التفصيلي.");
      return;
    }
    if (hasParty && selectedParty?.partyType === "COMPANY" && !externalTrackingRef.trim()) {
      setValidationError("شركة التوصيل تتطلب ادخال رقم البوليصة او الوصل.");
      return;
    }
    const rawFeeD = round2(D(fee || "0"));
    if (rawFeeD.lt(0)) {
      setValidationError("اجرة التوصيل غير صالحة.");
      return;
    }
    const partyDefaultD =
      selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)
        ? round2(D(selectedParty.defaultFee))
        : D(0);
    const feeD =
      feeCollection === "SHOP" && rawFeeD.lte(0) && partyDefaultD.gt(0)
        ? partyDefaultD
        : rawFeeD;
    if (feeCollection === "COUNTER" && feeD.lte(0)) {
      setValidationError("قبض الاجرة في الاستقبال يتطلب مبلغ اجرة اكبر من صفر.");
      return;
    }
    if (feeCollection === "SHOP" && !isPromoFreeShipping && !canWaiveShipping) {
      setValidationError("لا تملك صلاحية منح توصيل مجاني على حساب المكتبة بلا عرض فعال؛ اختر يدفعها الزبون الان مع الفاتورة او عند التسليم.");
      return;
    }
    if (feeCollection === "SHOP" && !canWaiveShipping && partyDefaultD.gt(0) && feeD.gt(partyDefaultD)) {
      setValidationError(`اجرة المندوب المدخلة (${feeD.toFixed(2)}) تتجاوز التسعيرة المعتمدة للجهة (${partyDefaultD.toFixed(2)}).`);
      return;
    }
    if (feeCollection === "SHOP" && hasParty && feeD.lte(0)) {
      setValidationError("التوصيل على حساب المكتبة يتطلب ادخال اجرة جهة التوصيل (اكبر من صفر) ليتم استقطاعها او دفعها للجهة.");
      return;
    }
    onSave({
      partyId: hasParty ? pid : 0,
      partyName: hasParty ? selectedParty!.name : "يُحدَّد لاحقاً عند الإسناد",
      fee: feeCollection === "SHOP" && feeD.lte(0) ? "" : feeD.toFixed(2),
      feeCollection,
      recipientName: recipientName.trim() || null,
      recipientPhone: recipientPhone.trim() || null,
      address: address.trim() || null,
      externalTrackingRef: hasParty ? externalTrackingRef.trim() || null : null,
    });
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md space-y-3 rounded-2xl border bg-card p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-extrabold">
            <Truck aria-hidden className="size-4 text-primary" />
            توصيل الطلب
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="اغلاق"
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>

        {validationError && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-bold text-destructive">
            {validationError}
          </p>
        )}

        <div className="space-y-1">
          <Label htmlFor="rec-dlv-party" className="text-xs">
            {feeCollection === "COUNTER" ? "جهة التوصيل (اختياري قبل الإسناد)" : "جهة التوصيل"}
          </Label>
          <AppSelect id="rec-dlv-party" value={partyId} onValueChange={handlePartyChange}>
            <option value="">
              {feeCollection === "COUNTER"
                ? "— غير محددة بعد (يُحدَّد المندوب عند الإسناد) —"
                : "— اختر مندوبا او شركة توصيل —"}
            </option>
            {parties.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name} ({p.partyType === "COMPANY" ? "شركة" : "مندوب"})
              </option>
            ))}
          </AppSelect>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">اجرة التوصيل</Label>
            <MoneyInput value={fee} onChange={setFee} ariaLabel="اجرة التوصيل" placeholder="0" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-coll" className="text-xs">تحصيل الاجرة</Label>
            <AppSelect
              id="rec-dlv-coll"
              value={feeCollection}
              disabled={isPromoFreeShipping}
              onValueChange={(next) => {
                const mode = next as "COURIER" | "COUNTER" | "SHOP";
                if (mode === "SHOP" && !isPromoFreeShipping && !canWaiveShipping) return;
                setFeeCollection(mode);
                setValidationError(null);
                if ((mode === "SHOP" || mode === "COUNTER") && (!fee || D(fee).lte(0)) && selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)) {
                  setFee(round2(D(selectedParty.defaultFee)).toFixed(2));
                } else if (mode === "SHOP" && fee && D(fee).lte(0)) {
                  setFee("");
                }
              }}
            >
              <option value="COURIER">{DELIVERY_FEE_COLLECTION_LABEL_AR.COURIER}</option>
              <option value="COUNTER">{DELIVERY_FEE_COLLECTION_LABEL_AR.COUNTER}</option>
              {(isPromoFreeShipping || canWaiveShipping || feeCollection === "SHOP") && (
                <option value="SHOP">{DELIVERY_FEE_COLLECTION_LABEL_AR.SHOP}</option>
              )}
            </AppSelect>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{DELIVERY_FEE_COLLECTION_HINT_AR[feeCollection]}</p>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-name" className="text-xs">اسم المستلم</Label>
            <Input
              id="rec-dlv-name"
              value={recipientName}
              onChange={(e) => setRecipientName(e.target.value)}
              placeholder="اسم المستلم"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-phone" className="text-xs">هاتف المستلم</Label>
            <IntlPhoneInput
              id="rec-dlv-phone"
              value={recipientPhone}
              onChange={setRecipientPhone}
              ariaLabel="هاتف المستلم"
            />
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor="rec-dlv-addr" className="text-xs">عنوان التوصيل</Label>
          <Input
            id="rec-dlv-addr"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="المنطقة — الشارع — اقرب نقطة دالة"
          />
        </div>

        {selectedParty?.partyType === "COMPANY" && (
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-track" className="text-xs">رقم بوليصة شركة التوصيل</Label>
            <Input
              id="rec-dlv-track"
              dir="ltr"
              value={externalTrackingRef}
              onChange={(e) => setExternalTrackingRef(e.target.value)}
              placeholder="امسح او اكتب رقم الوصل"
            />
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          {value ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={() => {
                onSave(null);
                onClose();
              }}
            >
              ازالة التوصيل
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              الغاء
            </Button>
            <Button type="button" size="sm" onClick={handleConfirm}>
              حفظ التوصيل
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
