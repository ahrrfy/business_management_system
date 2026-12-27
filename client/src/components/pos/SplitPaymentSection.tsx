import { useEffect } from "react";
import { AlertTriangle, Banknote, Split, X } from "lucide-react";
import { isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { D } from "@/lib/money";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "./PaymentReferenceField";
import { isSplitLegExternalConfirmed, parsePosLegAmountD } from "./posTotals";
import {
  type PosPaymentLegDraft,
  type PosColors as C,
  fmt,
} from "./posShared";

export { isSplitLegExternalConfirmed };

export interface SplitPaymentSectionProps {
  C: C;
  total: number;
  cartLen: number;
  paymentLegs: PosPaymentLegDraft[];
  onEnableSplit: () => void;
  onDisableSplit: () => void;
  onAddLeg?: () => void;
  onUpdateLeg: (
    legId: string,
    patch: Partial<Pick<PosPaymentLegDraft, "method" | "amount" | "paymentRef">>,
  ) => void;
  onRemoveLeg?: (legId: string) => void;
  onConfirmLegExternalPayment: (legId: string) => void;
  confirmingLegId: string | null;
  splitNonCashOverpay?: boolean;
  deliveryFeeHeld?: number;
  extraChargeAmount?: number;
}

export function SplitPaymentSection({
  C,
  total,
  cartLen,
  paymentLegs,
  onEnableSplit,
  onDisableSplit,
  onUpdateLeg,
  onConfirmLegExternalPayment,
  confirmingLegId,
  splitNonCashOverpay = false,
  deliveryFeeHeld = 0,
  extraChargeAmount = 0,
}: SplitPaymentSectionProps) {
  useEffect(() => {
    for (const leg of paymentLegs) {
      if (!isPosPaymentMethodEnabled(leg.method)) {
        onUpdateLeg(leg.id, { method: "CARD", paymentRef: "" });
      }
    }
  }, [paymentLegs, onUpdateLeg]);

  if (paymentLegs.length === 0) {
    return (
      <div style={{ padding: "2px 11px 2px", flexShrink: 0, display: "flex" }}>
        <button
          type="button"
          disabled={cartLen === 0 || total <= 0}
          onClick={onEnableSplit}
          data-testid="pos-enable-split-payment"
          style={{
            width: "100%",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            height: 29,
            padding: "0 9px",
            borderRadius: 7,
            border: `1.5px dashed ${C.primary}`,
            background: C.primarySoft,
            color: "var(--pos-primary-ink, var(--pos-primary))",
            fontFamily: "inherit",
            fontSize: 12,
            fontWeight: 800,
            cursor: cartLen === 0 || total <= 0 ? "not-allowed" : "pointer",
            opacity: cartLen === 0 || total <= 0 ? 0.5 : 1,
          }}
        >
          <Split aria-hidden size={13} />
          تقسيم الدفع (نقدي + بطاقة)
        </button>
      </div>
    );
  }

  const totalD = D(total);
  const sumD = paymentLegs.reduce(
    (acc, l) => acc.plus(parsePosLegAmountD(l.amount)),
    D(0),
  );

  const fillRemainingForLeg = (legId: string) => {
    const othersD = paymentLegs
      .filter((l) => l.id !== legId)
      .reduce((acc, l) => acc.plus(parsePosLegAmountD(l.amount)), D(0));
    const remD = totalD.minus(othersD);
    if (remD.gt(0)) {
      onUpdateLeg(legId, { amount: String(remD.toNumber()) });
    }
  };

  return (
    <div
      data-testid="pos-split-payment-panel"
      style={{
        padding: "4px 11px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 800, color: C.primary }}>
          <Split aria-hidden size={14} />
          تقسيم الدفع (نقدي + بطاقة)
        </span>
        <button
          type="button"
          onClick={onDisableSplit}
          data-testid="pos-disable-split-payment"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
            height: 25,
            padding: "0 8px",
            borderRadius: 6,
            border: `1px solid ${C.border}`,
            background: C.muted,
            color: C.mutedFg,
            fontFamily: "inherit",
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
          }}
        >
          <X aria-hidden size={12} />
          إلغاء التقسيم
        </button>
      </div>

      {paymentLegs.map((leg, idx) => {
        const legExtraD = idx === 0 ? D(deliveryFeeHeld).plus(extraChargeAmount) : D(0);
        const confirmed = isSplitLegExternalConfirmed(leg, legExtraD);
        const confirming = confirmingLegId === leg.id;
        const isCash = leg.method === "CASH";
        const tone = isCash ? C.cash : C.cardPay;
        const soft = isCash ? C.cashSoft : C.cardPaySoft;
        return (
          <div
            key={leg.id}
            data-testid={`pos-split-leg-${idx}`}
            style={{
              border: `1.5px solid color-mix(in oklch, ${tone} 40%, ${C.border})`,
              borderRadius: 8,
              padding: "6px 8px",
              background: soft,
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            {idx === 0 && D(deliveryFeeHeld).gt(0) && (
              <div style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: C.amber }}>
                يشمل أمانة التوصيل: {fmt(deliveryFeeHeld)} د.ع — الإجمالي على الجهاز: {fmt(D(leg.amount || 0).plus(D(deliveryFeeHeld)).toNumber())} د.ع
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  height: 30,
                  padding: "0 9px",
                  borderRadius: 6,
                  background: tone,
                  color: "#fff",
                  fontSize: "var(--text-xs)",
                  fontWeight: 900,
                  minWidth: 74,
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {isCash ? (
                  <>
                    <Banknote aria-hidden size={14} />
                    <span>نقدي</span>
                  </>
                ) : (
                  <>
                    <CardBrandLogos size="xs" pill className="px-0.5 py-0" imgClassName="h-2.5 w-auto max-w-[26px]" />
                    <span>بطاقة</span>
                  </>
                )}
              </span>

              <MoneyInput
                value={leg.amount}
                onChange={(raw) => onUpdateLeg(leg.id, { amount: raw })}
                placeholder="0"
                ariaLabel={`مبلغ الدفعة ${idx + 1}`}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 30,
                  border: `1.5px solid ${C.border}`,
                  borderRadius: 6,
                  background: C.card,
                  color: C.fg,
                  padding: "0 8px",
                  fontFamily: "inherit",
                  fontSize: 14,
                  fontWeight: 900,
                  direction: "ltr",
                  textAlign: "left",
                  outline: "none",
                }}
              />
              <button
                type="button"
                onClick={() => fillRemainingForLeg(leg.id)}
                title="تعبئة المبلغ المتبقي من إجمالي الفاتورة"
                style={{
                  height: 30,
                  padding: "0 8px",
                  borderRadius: 6,
                  border: `1px solid ${C.primary}`,
                  background: C.card,
                  color: C.primary,
                  fontFamily: "inherit",
                  fontSize: 12,
                  fontWeight: 800,
                  cursor: "pointer",
                  flexShrink: 0,
                }}
              >
                = المتبقي
              </button>
            </div>

            {leg.method !== "CASH" && (
              <PaymentReferenceField
                value={leg.paymentRef}
                onChange={(v) => onUpdateLeg(leg.id, { paymentRef: v })}
                method={leg.method}
                confirmed={confirmed}
                confirming={confirming}
                onConfirm={() => onConfirmLegExternalPayment(leg.id)}
                inputId={`pos-split-ref-${leg.id}`}
                colors={{
                  border: C.border,
                  muted: C.card,
                  mutedFg: C.mutedFg,
                  fg: C.fg,
                  amber: C.amber,
                  success: C.success,
                }}
                style={{ marginTop: 2 }}
              />
            )}
          </div>
        );
      })}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "3px 6px",
          borderRadius: 6,
          background: C.card,
          border: `1px solid ${C.border}`,
          fontSize: "var(--text-xs)",
          fontWeight: 800,
        }}
      >
        <span style={{ color: C.mutedFg }}>مجموع الدفعات المقسّمة</span>
        <span style={{ color: sumD.gte(totalD) ? C.success : C.amber, direction: "ltr" }}>
          {fmt(sumD.toNumber())} / {fmt(total)} د.ع
        </span>
      </div>

      {splitNonCashOverpay && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            padding: "4px 8px",
            borderRadius: 6,
            background: C.dangerSoft,
            color: C.danger,
            fontSize: "var(--text-xs)",
            fontWeight: 700,
          }}
        >
          <AlertTriangle aria-hidden size={13} style={{ flexShrink: 0 }} />
          <span>مجموع الدفعات غير النقدية يتجاوز إجمالي الفاتورة — الفكّة مسموحة على الشق النقدي فقط.</span>
        </div>
      )}
    </div>
  );
}
