import { useContext, useEffect, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { KeyRound, Truck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { isValidIqMobile, toLocalIqMobileDigits } from "@/components/form/PhoneDigitsInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { TrackingBarcodeInput } from "@/components/delivery/TrackingBarcodeInput";
import { D, round2 } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import {
  GOVERNORATES,
  deliveryFeeFor,
  stripLeadingGovernoratePrefixes,
} from "@shared/governorates";
import {
  DELIVERY_FEE_COLLECTION_HINT_AR,
  DELIVERY_FEE_COLLECTION_LABEL_AR,
} from "@shared/deliveryFeeCollection";
import {
  ManagerApprovalDialog,
  type ManagerApprovalInput,
} from "./ManagerApprovalDialog";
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
  onManagerApproved,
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
  onManagerApproved?: (approval: ManagerApprovalInput) => void;
}) {
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  return hasQueryClient ? (
    <ReceptionOrderDeliveryDialogWithTrpc
      open={open}
      value={value}
      parties={parties}
      defaultRecipientName={defaultRecipientName}
      defaultRecipientPhone={defaultRecipientPhone}
      canWaiveShipping={canWaiveShipping}
      freeShippingPromoName={freeShippingPromoName}
      onClose={onClose}
      onSave={onSave}
      onManagerApproved={onManagerApproved}
    />
  ) : (
    <ReceptionOrderDeliveryDialogInner
      open={open}
      value={value}
      parties={parties}
      defaultRecipientName={defaultRecipientName}
      defaultRecipientPhone={defaultRecipientPhone}
      canWaiveShipping={canWaiveShipping}
      freeShippingPromoName={freeShippingPromoName}
      verifyManager={null}
      verifyingManager={false}
      onClose={onClose}
      onSave={onSave}
      onManagerApproved={onManagerApproved}
    />
  );
}

function ReceptionOrderDeliveryDialogWithTrpc(props: {
  open: boolean;
  value: OrderDeliveryValue | null;
  parties: ReceptionDeliveryPartyItem[];
  defaultRecipientName: string;
  defaultRecipientPhone: string;
  canWaiveShipping?: boolean;
  freeShippingPromoName?: string | null;
  onClose: () => void;
  onSave: (next: OrderDeliveryValue | null) => void;
  onManagerApproved?: (approval: ManagerApprovalInput) => void;
}) {
  const verifyManagerM = trpc.sales.verifyManager.useMutation();
  return (
    <ReceptionOrderDeliveryDialogInner
      {...props}
      verifyManager={(approval) => verifyManagerM.mutateAsync({ approval })}
      verifyingManager={verifyManagerM.isPending}
    />
  );
}

function ReceptionOrderDeliveryDialogInner({
  open,
  value,
  parties,
  defaultRecipientName,
  defaultRecipientPhone,
  canWaiveShipping = true,
  freeShippingPromoName = null,
  verifyManager,
  verifyingManager,
  onClose,
  onSave,
  onManagerApproved,
}: {
  open: boolean;
  value: OrderDeliveryValue | null;
  parties: ReceptionDeliveryPartyItem[];
  defaultRecipientName: string;
  defaultRecipientPhone: string;
  canWaiveShipping?: boolean;
  freeShippingPromoName?: string | null;
  verifyManager: ((approval: ManagerApprovalInput) => Promise<unknown>) | null;
  verifyingManager: boolean;
  onClose: () => void;
  onSave: (next: OrderDeliveryValue | null) => void;
  onManagerApproved?: (approval: ManagerApprovalInput) => void;
}) {
  const isPromoFreeShipping = Boolean(freeShippingPromoName);
  const initialParsedAddr = stripLeadingGovernoratePrefixes(value?.address ?? "");
  const [partyId, setPartyId] = useState<string>(value?.partyId ? String(value.partyId) : "");
  const [governorate, setGovernorate] = useState<string>(
    value?.governorate?.trim() || initialParsedAddr.detectedGov,
  );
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
  const [address, setAddress] = useState<string>(initialParsedAddr.cleanAddress);
  const [externalTrackingRef, setExternalTrackingRef] = useState<string>(
    value?.externalTrackingRef ?? "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [shopManagerApproved, setShopManagerApproved] = useState(false);
  const [managerPromptOpen, setManagerPromptOpen] = useState(false);
  const [managerPromptError, setManagerPromptError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setShopManagerApproved(false);
      return;
    }
    const parsedAddr = stripLeadingGovernoratePrefixes(value?.address ?? "");
    setPartyId(value?.partyId ? String(value.partyId) : "");
    setGovernorate(value?.governorate?.trim() || parsedAddr.detectedGov);
    setFee(value?.fee ?? "");
    setFeeCollection(isPromoFreeShipping ? "SHOP" : (value?.feeCollection ?? "COURIER"));
    setRecipientName(value?.recipientName ?? defaultRecipientName ?? "");
    setRecipientPhone(value?.recipientPhone ?? defaultRecipientPhone ?? "");
    setAddress(parsedAddr.cleanAddress);
    setExternalTrackingRef(value?.externalTrackingRef ?? "");
    setValidationError(null);
    setShopManagerApproved(false);
    setManagerPromptOpen(false);
    setManagerPromptError(null);
  }, [open, value, defaultRecipientName, defaultRecipientPhone, isPromoFreeShipping]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !managerPromptOpen) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, managerPromptOpen]);

  if (!open) return null;

  const effectiveCanWaive = canWaiveShipping || shopManagerApproved;
  const selectedParty = parties.find((p) => Number(p.id) === Number(partyId)) ?? null;
  const govTariffD = governorate ? round2(D(deliveryFeeFor(governorate))) : D(0);

  function handlePartyChange(nextId: string) {
    setPartyId(nextId);
    setValidationError(null);
    const matched = parties.find((p) => Number(p.id) === Number(nextId));
    if (matched?.defaultFee && D(matched.defaultFee).gt(0) && (!fee || D(fee).lte(0))) {
      setFee(round2(D(matched.defaultFee)).toFixed(2));
    } else if (!nextId && govTariffD.gt(0) && (!fee || D(fee).lte(0))) {
      setFee(govTariffD.toFixed(2));
    }
  }

  function handleGovernorateChange(nextGov: string) {
    const prevQuoteD = governorate ? round2(D(deliveryFeeFor(governorate))) : D(0);
    const partyDef =
      selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)
        ? round2(D(selectedParty.defaultFee))
        : D(0);
    const currentFeeD = round2(D(fee || "0"));
    const matchesPrevQuote = prevQuoteD.gt(0) && currentFeeD.eq(prevQuoteD);
    const matchesInitialPartyDef = !governorate && partyDef.gt(0) && currentFeeD.eq(partyDef);
    setGovernorate(nextGov);
    setValidationError(null);
    if (nextGov && (!fee || currentFeeD.lte(0) || matchesPrevQuote || matchesInitialPartyDef)) {
      const quote = round2(D(deliveryFeeFor(nextGov)));
      const nextFeeD = quote.gt(0) ? quote : partyDef;
      if (nextFeeD.gt(0)) setFee(nextFeeD.toFixed(2));
    }
  }

  function applyShopMode() {
    setFeeCollection("SHOP");
    setValidationError(null);
    const partyDef =
      selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)
        ? round2(D(selectedParty.defaultFee))
        : D(0);
    const fallbackFee = partyDef.gt(0) ? partyDef : govTariffD;
    if ((!fee || D(fee).lte(0)) && fallbackFee.gt(0)) {
      setFee(fallbackFee.toFixed(2));
    } else if (fee && D(fee).lte(0)) {
      setFee("");
    }
  }

  async function handleManagerApprove(approval: ManagerApprovalInput) {
    if (!verifyManager) return;
    setManagerPromptError(null);
    try {
      await verifyManager(approval);
      setShopManagerApproved(true);
      onManagerApproved?.(approval);
      setManagerPromptOpen(false);
      applyShopMode();
    } catch (err) {
      setManagerPromptError(err instanceof Error ? err.message : "تعذر التحقق من اعتماد المدير");
    }
  }

  function handleConfirm() {
    const pid = Number(partyId);
    const hasParty = Number.isInteger(pid) && pid > 0 && Boolean(selectedParty);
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
    const rawFeeD = round2(D(fee || "0"));
    if (rawFeeD.lt(0)) {
      setValidationError("اجرة التوصيل غير صالحة.");
      return;
    }
    const partyDefaultD =
      selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)
        ? round2(D(selectedParty.defaultFee))
        : D(0);
    const defaultTariffD = partyDefaultD.gt(0) ? partyDefaultD : govTariffD;
    const feeD =
      feeCollection === "SHOP" && rawFeeD.lte(0) && defaultTariffD.gt(0)
        ? defaultTariffD
        : rawFeeD;
    if (feeCollection === "COUNTER" && feeD.lte(0)) {
      setValidationError("قبض الاجرة في الاستقبال يتطلب مبلغ اجرة اكبر من صفر.");
      return;
    }
    if (feeCollection === "SHOP" && !isPromoFreeShipping && !effectiveCanWaive) {
      if (verifyManager) {
        setManagerPromptOpen(true);
        return;
      }
      setValidationError("لا تملك صلاحية منح توصيل مجاني على حساب المكتبة بلا عرض فعال؛ اعتمد من المدير او اختر طريقة تحصيل اخرى.");
      return;
    }
    const capD = partyDefaultD.gt(govTariffD) ? partyDefaultD : govTariffD;
    if (feeCollection === "SHOP" && !effectiveCanWaive && capD.gt(0) && feeD.gt(capD)) {
      setValidationError(`اجرة المندوب المدخلة (${feeD.toFixed(2)}) تتجاوز التسعيرة المعتمدة (${capD.toFixed(2)}).`);
      return;
    }
    if (feeCollection === "SHOP" && hasParty && feeD.lte(0)) {
      setValidationError("التوصيل على حساب المكتبة يتطلب ادخال اجرة جهة التوصيل (اكبر من صفر) ليتم استقطاعها او دفعها للجهة.");
      return;
    }
    const cleanAddress = stripLeadingGovernoratePrefixes(address).cleanAddress || address.trim();
    onSave({
      partyId: hasParty ? pid : 0,
      partyName: hasParty ? selectedParty!.name : "يُحدَّد لاحقاً عند التجهيز",
      fee: feeCollection === "SHOP" && feeD.lte(0) ? "" : feeD.toFixed(2),
      feeCollection,
      recipientName: recipientName.trim() || null,
      recipientPhone: recipientPhone.trim() || null,
      address: cleanAddress || null,
      governorate: governorate.trim() || null,
      externalTrackingRef: hasParty ? externalTrackingRef.trim() || null : null,
    });
    onClose();
  }

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="توصيل الطلب"
        data-state="open"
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

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-gov" className="text-xs">المحافظة / المنطقة</Label>
            <AppSelect id="rec-dlv-gov" value={governorate} onValueChange={handleGovernorateChange}>
              <option value="">— اختر المحافظة —</option>
              {GOVERNORATES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="rec-dlv-party" className="text-xs">
              جهة التوصيل (اختياري قبل التجهيز)
            </Label>
            <AppSelect id="rec-dlv-party" value={partyId} onValueChange={handlePartyChange}>
              <option value="">— غير محددة بعد (تُحدَّد عند التجهيز) —</option>
              {parties.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  {p.name} ({p.partyType === "COMPANY" ? "شركة" : "مندوب"})
                </option>
              ))}
            </AppSelect>
          </div>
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
                if (mode === "SHOP" && !isPromoFreeShipping && !effectiveCanWaive) {
                  if (verifyManager) {
                    setManagerPromptError(null);
                    setManagerPromptOpen(true);
                  } else {
                    setValidationError("التوصيل على المكتبة يتطلب صلاحية او اعتماد مدير.");
                  }
                  return;
                }
                if (mode === "SHOP") {
                  applyShopMode();
                  return;
                }
                setFeeCollection(mode);
                setValidationError(null);
                const partyDef =
                  selectedParty?.defaultFee && D(selectedParty.defaultFee).gt(0)
                    ? round2(D(selectedParty.defaultFee))
                    : D(0);
                const fallbackFee = partyDef.gt(0) ? partyDef : govTariffD;
                if (mode === "COUNTER" && (!fee || D(fee).lte(0)) && fallbackFee.gt(0)) {
                  setFee(fallbackFee.toFixed(2));
                }
              }}
            >
              <option value="COURIER">{DELIVERY_FEE_COLLECTION_LABEL_AR.COURIER}</option>
              <option value="COUNTER">{DELIVERY_FEE_COLLECTION_LABEL_AR.COUNTER}</option>
              <option value="SHOP">{DELIVERY_FEE_COLLECTION_LABEL_AR.SHOP}</option>
            </AppSelect>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          <p className="text-2xs text-muted-foreground">{DELIVERY_FEE_COLLECTION_HINT_AR[feeCollection]}</p>
          {!isPromoFreeShipping && !effectiveCanWaive && verifyManager && (
            <button
              type="button"
              onClick={() => {
                setManagerPromptError(null);
                setManagerPromptOpen(true);
              }}
              className="inline-flex shrink-0 items-center gap-1 text-2xs font-bold text-primary hover:underline"
            >
              <KeyRound aria-hidden className="size-3" />
              اعتماد مدير للتوصيل المجاني
            </button>
          )}
        </div>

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
            <Label htmlFor="rec-dlv-track" className="text-xs">
              رقم بوليصة شركة التوصيل (اختياري قبل التغليف)
            </Label>
            <TrackingBarcodeInput
              id="rec-dlv-track"
              aria-label="رقم بوليصة شركة التوصيل"
              value={externalTrackingRef}
              onChange={setExternalTrackingRef}
              placeholder="امسح الباركود الان او اتركه ليُمسح عند التجهيز"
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
      {managerPromptOpen && (
        <ManagerApprovalDialog
          title="اعتماد مدير — توصيل على حساب المكتبة"
          description="امسح شارة المدير او ادخل رمز PIN لاعتماد تحمل المكتبة لاجرة التوصيل على هذا الطلب."
          zIndexClass="z-[160]"
          loading={verifyingManager}
          error={managerPromptError}
          onApprove={(approval) => {
            void handleManagerApprove(approval);
          }}
          onCancel={() => {
            setManagerPromptOpen(false);
            setManagerPromptError(null);
          }}
        />
      )}
    </>
  );
}
