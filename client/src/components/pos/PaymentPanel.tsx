import { DeliveryFeePaymentSummary } from "./DeliveryFeePaymentSummary";
// لوحة الدفع في الكاشير: المبلغ/الكوبون/طرق الدفع/مرجع الإثبات/الاستحقاق — وتفوّض الإجماليّات والنمباد ومنطقة الفعل لأجزائها.
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { useMediaQuery } from "@/hooks/useMobile";
import { useEffect, useRef, useState } from "react";
import { Check, X, AlertTriangle, Banknote, ChevronDown, ChevronUp, Calculator } from "lucide-react";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { POS_EXTERNAL_PAYMENT_PROOF_HINT, isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";
import { normalizeNumberInput } from "@shared/numberNormalize";
import { D, round2 } from "@/lib/money";
import { type PaymentMethod, type NumMode, QUICK_AMTS, fmt, type PosColors as C } from "./posShared";
import { PaymentTotals } from "./PaymentTotals";
import { Numpad } from "./Numpad";
import { PaymentActions } from "./PaymentActions";
import { SplitPaymentSection, type SplitPaymentSectionProps } from "./SplitPaymentSection";

export interface PaymentPanelProps {
  extraChargesSlot?: import("react").ReactNode; chargeOnlyDue?:number; extraChargeAmount?: number;
  C: C;
  total: number; payInput: string;
  subtotal: number;
  invoiceDiscountAmount: number;
  invoiceDiscountPct: string;
  setInvoiceDiscountPct: (value: string) => void;
  invoiceDiscountType?: "percent" | "amount";
  invoiceDiscountValue?: string;
  onInvoiceDiscountChange?: (value: string, type: "percent" | "amount") => void;
  maxDiscountAmount?: number;
  invoiceDiscountAllowed: boolean;
  effectiveHeaderCapPct: number;
  cashRoundingDelta: number;
  setPayInput: (updater: string | ((s: string) => string)) => void;
  paid: number; change: number; credit: number;
  isChange: boolean; isOwing: boolean;
  method: PaymentMethod; setMethod: (m: PaymentMethod) => void;
  paymentRef: string; setPaymentRef: (v: string) => void;
  externalPaymentConfirmed: boolean; externalPaymentPending: boolean; onConfirmExternalPayment: () => void;
  dueDate: string; setDueDate: (v: string) => void;
  numMode: NumMode; setNumMode: (m: NumMode) => void;
  numPress: (k: string) => void;
  onPay: () => void; onQuickPay: () => void;
  onSaveOnly?: () => void; saveOnlyDisabled?: boolean; saveOnlyDisabledReason?: string;
  cartLen: number; selId: number | null;
  isPending: boolean; canPay: boolean; hasCustomer: boolean;
  saleError: string | null; onDismissError: () => void;
  stacked: boolean;
  couponInput: string; couponCode: string | null; couponLabel: string | null;
  setCouponInput: (value: string) => void; onApplyCoupon: () => void; onClearCoupon: () => void;
  couponPending: boolean;
  codMode?: boolean;
  deliveryFeeHeld?: number; feeMethod?: PaymentMethod;
  isCreditBlocked?: boolean;
  splitPayment?: Omit<SplitPaymentSectionProps, "C" | "total" | "cartLen">;
}

export function PaymentPanel({ C, total, subtotal, invoiceDiscountAmount, invoiceDiscountPct, setInvoiceDiscountPct, invoiceDiscountAllowed, effectiveHeaderCapPct, cashRoundingDelta, payInput, setPayInput, paid, change, credit, isChange, isOwing, method, setMethod, paymentRef, setPaymentRef, externalPaymentConfirmed, externalPaymentPending, onConfirmExternalPayment, dueDate, setDueDate, numMode, setNumMode, numPress, onPay, onQuickPay, onSaveOnly, saveOnlyDisabled, saveOnlyDisabledReason, cartLen, isPending, canPay, hasCustomer, isCreditBlocked = false, saleError, onDismissError, stacked, couponInput, couponCode, couponLabel, setCouponInput, onApplyCoupon, onClearCoupon, couponPending, deliveryFeeHeld = 0, feeMethod, codMode = false, invoiceDiscountType, invoiceDiscountValue, onInvoiceDiscountChange, maxDiscountAmount, splitPayment,
  extraChargesSlot,chargeOnlyDue, extraChargeAmount = 0,
}: PaymentPanelProps) {
  const isSplitPayment = (splitPayment?.paymentLegs.length ?? 0) > 0;
  const dense = useMediaQuery("(max-height: 820px)");
  const ultra = useMediaQuery("(max-height: 660px)");
  const [displayPay, setDisplayPay] = useState(payInput);
  useEffect(() => {
    try {
      const norm = normalizeNumberInput(displayPay).normalized;
      if (norm !== payInput) setDisplayPay(payInput);
    } catch { setDisplayPay(payInput); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payInput]);
  useEffect(() => {
    if (!isPosPaymentMethodEnabled(method)) {
      setMethod("CARD");
      setPaymentRef("");
    }
  }, [method, setMethod, setPaymentRef]);
  const prevMethodRef = useRef(method);
  useEffect(() => {
    const prev = prevMethodRef.current;
    prevMethodRef.current = method;
    if (prev !== "CARD" && method === "CARD" && !payInput && !codMode && (cartLen > 0 || extraChargeAmount > 0)) {
      setPayInput(D(total).plus(extraChargeAmount).plus(chargeOnlyDue ? 0 : deliveryFeeHeld).toDecimalPlaces(2).toString());
    }
  }, [method, payInput, codMode, cartLen, extraChargeAmount, deliveryFeeHeld, chargeOnlyDue, total, setPayInput]);
  const [couponOpen, setCouponOpen] = useState(false);
  const showCoupon = !!couponCode || couponOpen;
  const [numpadOpen, setNumpadOpen] = useState<boolean>(() => {
    try {
      const stored = typeof window !== "undefined" ? window.localStorage.getItem("pos.numpadOpen") : null;
      if (stored === "1") return true;
      if (stored === "0") return false;
    } catch { /* localStorage may be blocked */ }
    return true;
  });
  const persistNumpad = (open: boolean) => {
    setNumpadOpen(open);
    try { window.localStorage.setItem("pos.numpadOpen", open ? "1" : "0"); } catch { /* ignore */ }
  };
  const setNumModeAndReveal = (m: NumMode) => {
    setNumMode(m);
    if ((m === "QTY" || m === "DISC") && !numpadOpen) persistNumpad(true);
  };
  const showQuickPay = !hasCustomer && !isOwing && !isSplitPayment;
  const blockPad = ultra ? "2px 11px 0" : "4px 11px 3px";

  // `cqh` تقيس ارتفاع اللوحة الفعليّ (لا الشاشة) ⇒ تتبع الزوم والدقّة والنافذة
  // بآليّةٍ واحدة. مكدَّساً يحدّد المحتوى ارتفاع اللوحة و`contain:size` الذي
  // يستلزمه container-type كان يطويها ⇒ نقيس هناك بالشاشة.
  const HU = stacked ? "vh" : "cqh";
  const fluid = (min: number, ratio: number, max: number) => `clamp(${min}px, ${ratio}${HU}, ${max}px)`;

  const payMethodStyle = (kind: "CASH" | "CARD", active: boolean, disabled = false): React.CSSProperties => {
    const tone = kind === "CASH" ? C.cash : C.cardPay;
    const ink = kind === "CASH" ? "var(--sem-pos)" : "var(--sem-info)";
    const soft = kind === "CASH" ? C.cashSoft : C.cardPaySoft;
    return {
      flex: 1, minWidth: 0, display: "flex", flexDirection: "row" as const, alignItems: "center", justifyContent: "center",
      gap: 6, height: fluid(34, 4.4, 42), fontSize: dense ? 13 : 13.5, fontWeight: 900,
      border: `2px solid ${active ? tone : `color-mix(in oklch, ${tone} 42%, ${C.border})`}`,
      borderRadius: 9, cursor: disabled ? "not-allowed" : "pointer", fontFamily: "inherit",
      background: active ? tone : soft, color: active ? "#ffffff" : ink,
      transition: "background .12s, color .12s, border-color .12s, box-shadow .12s", userSelect: "none" as const,
      boxShadow: active ? `0 3px 10px color-mix(in oklch, ${tone} 35%, transparent)` : "none",
      opacity: disabled ? 0.55 : 1,
    };
  };

  const modeLabel = numMode === "QTY"  ? "الكمية — المنتج المحدد"
    : numMode === "DISC" ? "خصم % على المنتج"
    : "المبلغ المستلم";

  return (
    <div style={{
      width: stacked ? "100%" : 420, maxWidth: "100%",
      // مكدَّساً: تشارك المساحة وتنكمش. كانت flexShrink:0 بارتفاعها الطبيعيّ ⇒ تفيض فتُقصّ.
      ...(stacked ? { flex: "1 1 auto" } : { flexShrink: 0 }),
      minHeight: 0,
      display: "flex", flexDirection: "column",
      containerType: stacked ? undefined : "size",
      background: C.card, borderRadius: 10, border: `1px solid ${C.border}`, overflow: "hidden",
    }}>

      {/* خطأ بيع حرِج ثابت (بديل toast العابر) — يبقى ظاهراً حتى محاولة جديدة/إغلاق يدوي */}
      {saleError && (
        <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 12px", background: C.dangerSoft, borderBottom: `1px solid ${C.danger}`, color: C.danger, fontSize: 12.5, fontWeight: 700, flexShrink: 0 }}>
          <AlertTriangle aria-hidden size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <span style={{ flex: 1, lineHeight: 1.4 }}>{saleError}</span>
          <button onClick={onDismissError} aria-label="إغلاق التنبيه" style={{ background: "none", border: "none", cursor: "pointer", color: C.danger, lineHeight: 1, padding: 0, display: "inline-flex", flexShrink: 0 }}><X aria-hidden size={15} /></button>
        </div>
      )}


      {/* Total */}
      <PaymentTotals
        C={C} ultra={ultra} fluid={fluid}
        total={total} subtotal={subtotal}
        invoiceDiscountAmount={invoiceDiscountAmount}
        invoiceDiscountPct={invoiceDiscountPct} setInvoiceDiscountPct={setInvoiceDiscountPct}
        invoiceDiscountAllowed={invoiceDiscountAllowed}
        effectiveHeaderCapPct={effectiveHeaderCapPct}
        cashRoundingDelta={cashRoundingDelta}
        invoiceDiscountType={invoiceDiscountType}
        invoiceDiscountValue={invoiceDiscountValue}
        onInvoiceDiscountChange={onInvoiceDiscountChange}
        maxDiscountAmount={maxDiscountAmount}
        extraChargeAmount={extraChargeAmount}
      />

      {/* منطقة الإدخال — الوحيدة القابلة للتمرير. شبكة الأمان: مهما ضاق الارتفاع
          (زوم/دقّة/تكبير خطّ النظام) تُمرَّر هذه وحدها، ويبقى الإجمالي فوقها وأزرار
          الدفع تحتها ظاهرَين دائماً. بلا هذا كان الفائض يُقصّ بصمت بلا شريط تمرير. */}
      {/* منطقة الإدخال — أزرار الدفع والمبلغ والنمباد مصفوفة بذكاء لتفادي أي تمرير */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", scrollbarWidth: "thin" }}>
      {extraChargesSlot}

      {/* طريقة الدفع — زرّان بارزان بألوان مميزة (نقدي أخضر زمردي / بطاقة أزرق ملكي) */}
      {!isSplitPayment && (
      <div style={{ padding: dense ? "3px 11px 2px" : "5px 11px 3px", flexShrink: 0 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 7 }}>
          <button type="button" style={payMethodStyle("CASH", method === "CASH")} onClick={() => setMethod("CASH")}>
            <Banknote aria-hidden size={18} /><span>نقدي</span>
          </button>
          <button type="button" style={payMethodStyle("CARD", method === "CARD")} onClick={() => setMethod("CARD")}>
            <CardBrandLogos size="xs" pill={method === "CARD"} className="min-w-0 shrink px-1 py-0.5" imgClassName="h-3.5 w-auto max-w-[34px]" /><span style={{ whiteSpace: "nowrap" }}>بطاقة</span>
          </button>
        </div>
        {method !== "CASH" && (
          <div id="pos-external-payment-proof" role="status" style={{ marginTop: 4, display: "flex", alignItems: "flex-start", gap: 5, color: C.mutedFg, fontSize: "var(--text-xs)", fontWeight: 700, lineHeight: 1.4 }}>
            <AlertTriangle aria-hidden size={13} style={{ marginTop: 1, flexShrink: 0 }} />
            <span>{POS_EXTERNAL_PAYMENT_PROOF_HINT}</span>
          </div>
        )}
      </div>
      )}

      {splitPayment && (
        <SplitPaymentSection C={C} total={chargeOnlyDue ?? round2(D(total).plus(extraChargeAmount)).toNumber()} cartLen={cartLen||(chargeOnlyDue?1:0)} {...splitPayment} deliveryFeeHeld={deliveryFeeHeld} extraChargeAmount={0} />
      )}

      {/* Amount display — حقل إدخال المبلغ وزر طي النمباد */}
      {!isSplitPayment && (
      <div style={{ padding: "2px 11px 0", flexShrink: 0 }}>
        <div style={{ background: C.muted, border: `1.5px solid ${C.border}`, borderRadius: 8, padding: "2px 8px 2px 10px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, minHeight: fluid(ultra ? 32 : 36, 4.8, 42) }}>
          <span style={{ fontSize: 12, color: C.mutedFg, flexShrink: 0 }}>{modeLabel}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, justifyContent: "flex-end" }}>
            {numMode === "PAY" ? (
              <input
                type="text"
                inputMode="decimal"
                value={displayPay}
                onChange={(e) => {
                  const src = e.target.value;
                  setDisplayPay(src);
                  if (src === "") { setPayInput(""); return; }
                  if (!/^[\d.,،٫\-]*$/.test(src)) return;
                  const result = normalizeNumberInput(src);
                  if (result.ambiguous) return;
                  const n = result.normalized;
                  if (!n) return;
                  if (!/^-?\d+\.?\d*$|^-?\d*\.\d+$/.test(n)) return;
                  if (!Number.isFinite(Number(n))) return;
                  setPayInput(n);
                }}
                onFocus={(e) => e.currentTarget.select()}
                placeholder="0"
                aria-label="المبلغ المستلم من الزبون"
                style={{
                  flex: 1, minWidth: 0, maxWidth: 180,
                  border: "none", outline: "none", background: "transparent",
                  fontSize: fluid(18, 2.6, 22), fontWeight: 900, direction: "ltr",
                  textAlign: "left", fontFamily: "inherit",
                  color: payInput ? (isOwing ? C.amber : C.primary) : C.fg,
                }}
              />
            ) : (
              <span style={{ fontSize: fluid(18, 2.6, 22), fontWeight: 900, direction: "ltr", marginRight: 6, color: C.mutedFg }}>—</span>
            )}
            <button
              type="button"
              onClick={() => persistNumpad(!numpadOpen)}
              aria-label={numpadOpen ? "إخفاء لوحة الأرقام" : "إظهار لوحة الأرقام"}
              title={numpadOpen ? "إخفاء لوحة الأرقام لتوسيع طرق الدفع" : "إظهار لوحة الأرقام للكاشير اللمسيّ"}
              style={{
                display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 3,
                height: 26, padding: "0 6px",
                border: `1.5px solid ${numpadOpen ? C.primary : C.border}`,
                borderRadius: 6,
                background: numpadOpen ? C.primary : C.card,
                color: numpadOpen ? C.primaryFg : C.mutedFg,
                fontFamily: "inherit", fontSize: 12, fontWeight: 800, cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <Calculator aria-hidden size={12} />
              {numpadOpen ? (
                    <ChevronUp aria-hidden size={12} />
                  ) : (
                    <ChevronDown aria-hidden size={12} />
                  )}
            </button>
          </div>
        </div>
      </div>
      )}

      {/* Quick amounts — رقائق الفئات النقدية العراقية السريعة ظاهرة دائماً حتى على شاشات اللمس ١٥ بوصة */}
      {!isSplitPayment && numMode === "PAY" && method === "CASH" && (
        <div style={{ padding: "2px 11px 0", display: "flex", gap: 3, flexWrap: "wrap", flexShrink: 0 }}>
          {QUICK_AMTS.map((a) => (
            <button key={a} type="button" onClick={() => setPayInput(String(a))}
              style={{ height: fluid(24, 3.4, 29), padding: "0 7px", background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, cursor: "pointer", fontSize: "var(--text-xs)", fontWeight: 800, color: C.fg, fontFamily: "inherit", touchAction: "manipulation" }}>
              {fmt(a)}
            </button>
          ))}
          {(cartLen > 0 || extraChargeAmount > 0) && (
            <button type="button" onClick={() => setPayInput(D(total).plus(extraChargeAmount).plus(chargeOnlyDue ? 0 : deliveryFeeHeld).toDecimalPlaces(2).toString())}
              style={{ height: fluid(24, 3.4, 29), padding: "0 7px", background: C.card, border: `1px solid ${C.primary}`, borderRadius: 6, cursor: "pointer", fontSize: "var(--text-xs)", fontWeight: 800, color: "var(--pos-primary-ink, var(--pos-primary))", fontFamily: "inherit", touchAction: "manipulation" }}>
              = الكل
            </button>
          )}
          {cartLen > 0 && hasCustomer && (
            <button type="button" disabled={isCreditBlocked} onClick={() => { if (!isCreditBlocked) setPayInput("0"); }}
              title={isCreditBlocked ? "هذا الزبون نقديّ فقط (لا يقبل الآجل وفق بطاقته)" : "بيع آجل بالكامل (المقبوض = صفر)"}
              style={{ height: fluid(24, 3.4, 29), padding: "0 7px", background: isCreditBlocked ? C.muted : C.card, border: `1px solid ${isCreditBlocked ? C.border : C.amber}`, borderRadius: 6, cursor: isCreditBlocked ? "not-allowed" : "pointer", fontSize: "var(--text-xs)", fontWeight: 800, color: isCreditBlocked ? C.mutedFg : "var(--pos-amber-ink, var(--pos-amber))", fontFamily: "inherit", opacity: isCreditBlocked ? 0.65 : 1, touchAction: "manipulation" }}>
              = آجل كامل
            </button>
          )}
        </div>
      )}

      {/* Numpad */}
      <Numpad
        C={C} fluid={fluid} blockPad={blockPad} ultra={ultra}
        numMode={numMode} numpadOpen={numpadOpen}
        setNumModeAndReveal={setNumModeAndReveal} numPress={numPress}
      />

      <DeliveryFeePaymentSummary amount={deliveryFeeHeld} method={feeMethod ?? method} />
      {/* مرجع ومحاولة الدفع غير النقدي — لا يُفتح الإتمام قبل CONFIRMED خادمية */}
      {!isSplitPayment && (
      <PaymentReferenceField
        value={paymentRef}
        onChange={setPaymentRef}
        method={method}
        confirmed={externalPaymentConfirmed}
        confirming={externalPaymentPending}
        onConfirm={onConfirmExternalPayment}
        inputId="pos-payment-reference"
        colors={{ border: C.border, muted: C.muted, mutedFg: C.mutedFg, fg: C.fg, amber: C.amber, success: C.success }}
        style={{ padding: blockPad, flexShrink: 0 }}
      />
      )}

      {/* تاريخ استحقاق الآجل (اختياري) — يظهر مع دفعة جزئية فقط */}
      {isOwing && (
        <div style={{ padding: blockPad, flexShrink: 0, display: "flex", alignItems: "center", gap: 8 }}>
          <label htmlFor="pos-due-date" style={{ fontSize: "var(--text-xs)", color: C.mutedFg, fontWeight: 700, whiteSpace: "nowrap" }}>
            تاريخ استحقاق الآجل (اختياري)
          </label>
          <input
            id="pos-due-date"
            type="date"
            dir="ltr"
            lang="en-GB"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            style={{ flex: 1, minWidth: 0, height: 32, border: `1.5px solid ${C.border}`, borderRadius: 7, background: C.muted, color: C.fg, fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, padding: "0 8px", outline: "none", boxSizing: "border-box" }}
          />
        </div>
      )}

      {/* كوبون CRM — مطوي اختياري لتوفير المساحة إلا عند طلبه أو تفعيله */}
      <div style={{ padding: "2px 11px 2px", flexShrink: 0 }}>
        {!showCoupon ? (
          <button
            type="button"
            onClick={() => setCouponOpen(true)}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "none", border: "none", padding: "2px 0", cursor: "pointer", fontFamily: "inherit", fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--pos-primary-ink, var(--pos-primary))" }}
          >
            <ChevronDown aria-hidden size={12} /> هل لديك كوبون خصم؟
          </button>
        ) : (
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 2 }}>
              <span style={{ fontSize: 12, color: C.mutedFg, fontWeight: 700 }}>كوبون خصم</span>
              {!couponCode && (
                <button type="button" onClick={() => setCouponOpen(false)} style={{ background: "none", border: "none", cursor: "pointer", color: C.mutedFg, fontSize: 12, fontFamily: "inherit" }}>إغلاق</button>
              )}
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <input
                aria-label="رمز كوبون الخصم"
                value={couponInput}
                onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                onKeyDown={(e) => { if (e.key === "Enter") onApplyCoupon(); }}
                placeholder="رمز الكوبون"
                disabled={!cartLen || couponPending}
                style={{ minWidth: 0, flex: 1, height: 28, border: `1.5px solid ${couponCode ? C.success : C.border}`, borderRadius: 6, background: C.muted, color: C.fg, padding: "0 8px", fontFamily: "inherit", fontSize: 12, fontWeight: 800, direction: "ltr" }}
              />
              {couponCode ? (
                <button type="button" onClick={onClearCoupon} style={{ height: 28, padding: "0 8px", border: `1px solid ${C.danger}`, borderRadius: 6, background: C.dangerSoft, color: "var(--pos-danger-ink, var(--pos-danger))", fontFamily: "inherit", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>إزالة</button>
              ) : (
                <button type="button" disabled={!cartLen || !couponInput.trim() || couponPending} onClick={onApplyCoupon} style={{ height: 28, padding: "0 10px", border: 0, borderRadius: 6, background: C.primary, color: C.primaryFg, fontFamily: "inherit", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>{couponPending ? "…" : "تطبيق"}</button>
              )}
            </div>
            {couponCode && (
              <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--pos-primary-ink, var(--pos-success))", fontWeight: 800, marginTop: 2 }}>
                <Check size={12} aria-hidden="true" />
                <span>{couponLabel ?? couponCode}</span>
              </div>
            )}
          </div>
        )}
      </div>

      </div>{/* ← نهاية منطقة الإدخال القابلة للتمرير */}

      <PaymentActions
        C={C} dense={dense} ultra={ultra} fluid={fluid}
        total={D(total).plus(extraChargeAmount).toNumber()}
        cartLen={cartLen} payInput={isSplitPayment ? String(paid) : payInput}
        isChange={isChange} isOwing={isOwing} change={change} credit={credit}
        showQuickPay={showQuickPay}
        codMode={codMode}
        isCreditBlocked={isCreditBlocked}
        canPay={canPay} isPending={isPending} hasCustomer={hasCustomer}
        method={method} externalPaymentConfirmed={externalPaymentConfirmed}
        onPay={onPay} onQuickPay={onQuickPay}
        onSaveOnly={onSaveOnly} saveOnlyDisabled={saveOnlyDisabled} saveOnlyDisabledReason={saveOnlyDisabledReason}
        onEnableSplit={!isSplitPayment && splitPayment ? splitPayment.onEnableSplit : undefined}
      />
    </div>
  );
}
