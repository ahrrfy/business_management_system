import React, { useEffect, useRef, useState } from "react";
import {
  Banknote,
  CreditCard,
  Clock,
  Save,
  Check,
  Pencil,
} from "lucide-react";
import { normalizeNumberInput } from "@shared/numberNormalize";
import { ACTION_LABELS } from "@shared/actionLabels";
import { D, roundCashIQD } from "@/lib/money";
import { CopyButton } from "@/components/CopyButton";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import type { PrintCartLine as CartLine } from "@/components/print-pos/PrintCartList";
import type { PaymentMethod, EditingInvoiceInfo } from "./PrintPosCheckout";

export interface PrintBottomToolbarProps {
  C: {
    card: string;
    border: string;
    primary: string;
    primaryFg: string;
    primarySoft: string;
    muted: string;
    mutedFg: string;
    fg: string;
    success: string;
    amber: string;
    danger: string;
  };
  cart: CartLine[];
  total: number;
  extraChargeAmount?: number;
  payInput: string;
  setPayInput: (u: string | ((s: string) => string)) => void;
  method: PaymentMethod;
  setMethod: (m: PaymentMethod) => void;
  paymentRef: string;
  setPaymentRef: (v: string) => void;
  externalPaymentConfirmed: boolean;
  externalFullPaymentConfirmed: boolean;
  externalPaymentPending: boolean;
  onConfirmExternalPayment: () => void;
  onPay: () => void;
  onQuickPay?: () => void;
  onSaveOnly?: () => void;
  saveOnlyDisabled?: boolean;
  onReserve: () => void;
  isPending: boolean;
  customerId: number | null;
  contactName: string;
  contactPhone: string;
  editingInvoice: EditingInvoiceInfo | null;
  splitMode?: boolean;
  onToggleSplitMode?: () => void;
  splitTotalPaid?: number;
  splitTotalPaidExact?: string;
  splitLegsValid?: boolean;
}

const fmt = (n: number) => Number(n || 0).toLocaleString("en-US");
const fmtDecimalExact = (val: ReturnType<typeof D>) => {
  const fixed = val.toDecimalPlaces(2).toFixed(2).replace(/\.?0+$/, "");
  const [intPart, fracPart] = fixed.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart ? `${grouped}.${fracPart}` : grouped;
};
const riqd = (n: number) => roundCashIQD(n).toNumber();

function Method({
  m,
  Icon,
  label,
  active,
  onClick,
  activeColor,
  activeGradient,
  activeBorder,
  shadowColor,
}: {
  m: PaymentMethod;
  Icon: React.ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean }>;
  label: string;
  active: boolean;
  onClick: () => void;
  activeColor: string;
  activeGradient: string;
  activeBorder: string;
  shadowColor: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 7,
        height: 42,
        minHeight: 0,
        padding: "0 16px",
        borderRadius: 9,
        border: active ? `2px solid ${activeBorder}` : `1.5px solid ${activeColor}66`,
        background: active ? activeGradient : `${activeColor}14`,
        color: active ? "#fff" : (m === "CASH" ? "var(--sem-pos)" : "var(--pos-card-pay-ink, #005ec4)"),
        fontWeight: 900,
        fontSize: 13.5,
        cursor: "pointer",
        fontFamily: "inherit",
        boxShadow: active ? `0 3px 10px ${shadowColor}` : "none",
        transition: "all 0.15s ease",
      }}
    >
      {m === "CARD" ? <CardBrandLogos size="sm" /> : <Icon size={19} aria-hidden />}
      <span>{label}</span>
    </button>
  );
}

export function PrintBottomToolbar({
  C,
  cart,
  total,
  extraChargeAmount = 0,
  payInput,
  setPayInput,
  method,
  setMethod,
  paymentRef,
  setPaymentRef,
  externalPaymentConfirmed,
  externalFullPaymentConfirmed,
  externalPaymentPending,
  onConfirmExternalPayment,
  onPay,
  onSaveOnly,
  saveOnlyDisabled = false,
  onReserve,
  isPending,
  customerId,
  contactName,
  contactPhone,
  editingInvoice,
  splitMode = false,
  onToggleSplitMode,
  splitTotalPaid = 0,
  splitTotalPaidExact,
  splitLegsValid = false,
}: PrintBottomToolbarProps) {
  const [displayPay, setDisplayPay] = useState(payInput);

  useEffect(() => {
    try {
      const norm = normalizeNumberInput(displayPay).normalized;
      if (norm !== payInput) setDisplayPay(payInput);
    } catch {
      setDisplayPay(payInput);
    }
  }, [payInput]);

  useEffect(() => {
    if (method !== "CASH" && method !== "CARD") {
      setMethod("CARD");
      setPaymentRef("");
    }
  }, [method, setMethod, setPaymentRef]);

  const cartLen = cart.length;
  const prevMethodRef = useRef(method);
  useEffect(() => {
    const prev = prevMethodRef.current;
    prevMethodRef.current = method;
    if (prev !== "CARD" && method === "CARD" && !payInput.trim() && (cartLen > 0 || extraChargeAmount > 0)) {
      setPayInput(D(total).plus(extraChargeAmount).toDecimalPlaces(2).toString());
    }
  }, [method, payInput, cartLen, extraChargeAmount, total, setPayInput]);
  const splitPaidD = splitMode ? D(splitTotalPaidExact ?? splitTotalPaid) : D(0);
  const paid = splitMode ? splitPaidD.toNumber() : Number(payInput || 0);
  const cashTotal = !splitMode && method === "CASH" ? riqd(total) : total;
  const grandDue = D(cashTotal).plus(extraChargeAmount).toNumber();
  const cashTotalD = D(grandDue);
  const change = paid - grandDue;
  const creditD = splitMode ? cashTotalD.minus(splitPaidD) : D(grandDue).minus(paid);
  const credit = creditD.toNumber();
  const isChange = !splitMode && paid > 0 && paid >= grandDue;
  const isOwing = splitMode
    ? splitPaidD.plus(0.005).lt(cashTotalD)
    : payInput !== "" && paid < grandDue;
  const hasZeroLine = cart.some((c) => c.price <= 0);

  const hasCustomerInfo =
    customerId != null || contactName.trim().length > 0 || contactPhone.trim().length > 0;
  const canReserve = cartLen > 0 && !hasZeroLine && hasCustomerInfo && !editingInvoice && !splitMode;
  const effectiveExtConfirmed = payInput.trim() === "" ? externalFullPaymentConfirmed : externalPaymentConfirmed;
  const hasPayable = cartLen > 0 || extraChargeAmount > 0;
  const canPay =
    hasPayable &&
    !hasZeroLine &&
    (editingInvoice != null ||
      (splitMode
        ? splitLegsValid && (!isOwing || customerId != null)
        : (!isOwing || customerId != null) && effectiveExtConfirmed));
  const canSaveOnly = canPay && !isPending && !saveOnlyDisabled && editingInvoice == null;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "6px 10px",
        padding: "7px 14px",
        minHeight: 62,
        flexShrink: 0,
        background: C.card,
        borderTop: `1.5px solid ${C.border}`,
        position: "relative",
        zIndex: 30,
        boxShadow: "0 -4px 14px rgba(0,0,0,0.07)",
        direction: "rtl",
        boxSizing: "border-box",
        overflowX: "visible",
        overflowY: "visible",
        maxWidth: "100%",
      }}
    >
      {/* ── اليمين: الإجمالي والمستلم والباقي ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {/* شارة الإجمالي */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 14px",
            borderRadius: 9,
            background: C.primary,
            color: C.primaryFg,
            flexShrink: 0,
            boxShadow: "0 2px 8px rgba(0,0,0,0.1)",
          }}
        >
          <span style={{ fontSize: 12.5, fontWeight: 700, opacity: 0.9 }}>
            {extraChargeAmount > 0 ? "الإجمالي + الأجور:" : "الإجمالي:"}
          </span>
          <span style={{ fontSize: 21, fontWeight: 900, direction: "ltr", letterSpacing: "-0.5px" }}>
            {fmt(grandDue)}
          </span>
          <span style={{ fontSize: "var(--text-2xs)", opacity: 0.85 }}>د.ع</span>
          {!splitMode && method === "CASH" && cashTotal !== total && (
            <span
              style={{
                fontSize: "var(--text-2xs)",
                fontWeight: 800,
                opacity: 0.9,
                background: "rgba(255,255,255,0.22)",
                padding: "2px 6px",
                borderRadius: 5,
              }}
              title={`الأصلي قبل التقريب: ${fmt(total)} د.ع`}
            >
              مقرّب نقداً
            </span>
          )}
        </div>

        {/* حقل المستلم المفرد أو ملخص مجموع أرجل الدفع المقسم */}
        {splitMode ? (
          <div
            data-testid="print-pos-split-paid-summary"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              background: C.muted,
              border: `1.5px solid ${C.border}`,
              borderRadius: 9,
              padding: "0 10px",
              height: 42,
              flexShrink: 0,
            }}
          >
            <span style={{ fontSize: 12, color: C.mutedFg, fontWeight: 700, whiteSpace: "nowrap" }}>
              مجموع الدفعات:
            </span>
            <span
              style={{
                fontSize: 16,
                fontWeight: 900,
                direction: "ltr",
                fontFamily: "inherit",
                color: isOwing ? C.amber : C.primary,
              }}
            >
              {fmtDecimalExact(splitPaidD)} د.ع
            </span>
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              background: C.muted,
              border: `1.5px solid ${C.border}`,
              borderRadius: 9,
              padding: "0 8px",
              height: 42,
              flexShrink: 0,
            }}
          >
            <span style={{ fontSize: 12, color: C.mutedFg, fontWeight: 700, whiteSpace: "nowrap" }}>
              {editingInvoice ? "دفعة إضافية:" : "المستلم:"}
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={displayPay}
              onChange={(e) => {
                const src = e.target.value;
                setDisplayPay(src);
                if (src === "") {
                  setPayInput("");
                  return;
                }
                if (!/^[\d.,،٫]*$/.test(src)) return;
                const result = normalizeNumberInput(src);
                if (result.ambiguous) return;
                const n = result.normalized;
                if (!n) return;
                if (!/^\d+\.?\d*$|^\d*\.\d+$/.test(n)) return;
                if (!Number.isFinite(Number(n))) return;
                setPayInput(n);
              }}
              onFocus={(e) => e.currentTarget.select()}
              placeholder="0"
              aria-label="المبلغ المستلم"
              style={{
                width: 85,
                border: "none",
                outline: "none",
                background: "transparent",
                fontSize: 16,
                fontWeight: 900,
                direction: "ltr",
                textAlign: "center",
                fontFamily: "inherit",
                color: payInput ? (isOwing ? C.amber : C.primary) : C.fg,
              }}
            />
            <button
              type="button"
              onClick={() => setPayInput(String(grandDue))}
              disabled={!cartLen && !(extraChargeAmount > 0)}
              title="ملء المبلغ الإجمالي"
              style={{
                height: 26,
                minHeight: 0,
                padding: "0 8px",
                border: `1px solid ${C.primary}`,
                borderRadius: 6,
                background: C.primarySoft,
                color: "var(--pos-primary-ink, var(--pos-primary))",
                fontFamily: "inherit",
                fontSize: "var(--text-xs)",
                fontWeight: 800,
                cursor: cartLen ? "pointer" : "not-allowed",
                opacity: cartLen ? 1 : 0.5,
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              = الكل
            </button>
            {method === "CASH" && (
              <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                {[5000, 10000, 25000, 50000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    disabled={!cartLen && !(extraChargeAmount > 0)}
                    onClick={() => setPayInput(String(amt))}
                    style={{
                      height: 26,
                      minHeight: 0,
                      padding: "0 6px",
                      border: `1px solid ${C.border}`,
                      borderRadius: 6,
                      background: C.card,
                      color: C.fg,
                      fontFamily: "inherit",
                      fontSize: "var(--text-xs)",
                      fontWeight: 800,
                      cursor: cartLen ? "pointer" : "not-allowed",
                      opacity: cartLen ? 1 : 0.5,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {fmt(amt)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* شارة الباقي للعميل */}
        {cartLen > 0 && !!payInput && isChange && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              background: "rgba(16, 185, 129, 0.12)",
              border: "1.5px solid var(--sem-pos, #10b981)",
              borderRadius: 8,
              padding: "3px 10px",
              height: 38,
              flexShrink: 0,
            }}
          >
            <span style={{ fontSize: 12, color: "var(--sem-pos, #10b981)", fontWeight: 700 }}>
              الباقي:
            </span>
            <span style={{ fontSize: 15, fontWeight: 900, color: "var(--sem-pos, #10b981)", direction: "ltr" }}>
              {fmt(change)} د.ع
            </span>
            <CopyButton value={change} title="نسخ الباقي" successMessage="تم نسخ الباقي" />
          </div>
        )}

        {/* شارة المتبقي الآجل */}
        {cartLen > 0 && (splitMode ? splitPaidD.gt(0) : !!payInput) && isOwing && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              background: "rgba(245, 158, 11, 0.12)",
              border: "1.5px solid var(--sem-warn, #f59e0b)",
              borderRadius: 8,
              padding: "3px 10px",
              height: 38,
              flexShrink: 0,
            }}
          >
            <span style={{ fontSize: 12, color: "var(--sem-warn, #d97706)", fontWeight: 700 }}>
              المتبقي (آجل):
            </span>
            <span style={{ fontSize: 15, fontWeight: 900, color: "var(--sem-warn, #d97706)", direction: "ltr" }}>
              {splitMode ? fmtDecimalExact(creditD) : fmt(credit)} د.ع
            </span>
            <CopyButton value={credit} title="نسخ المتبقي" successMessage="تم نسخ المتبقي" />
            {!splitMode && onToggleSplitMode && !editingInvoice && Number(payInput) > 0 && credit > 0 && (
              <button
                type="button"
                onClick={onToggleSplitMode}
                data-testid="print-pos-complete-remaining-split"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  height: 26,
                  padding: "0 8px",
                  borderRadius: 6,
                  border: `1px solid ${C.primary}`,
                  background: C.primarySoft,
                  color: C.primary,
                  fontFamily: "inherit",
                  fontSize: "var(--text-xs)",
                  fontWeight: 800,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {method === "CASH" ? "استكمال ببطاقة/طريقة أخرى" : "استكمال نقداً/طريقة أخرى"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* فاصل */}
      <div style={{ width: 1, height: 36, background: C.border, flexShrink: 0 }} />

      {/* ── الوسط: طرق التحصيل ملونة وكبيرة ومميزة (نقدي / بطاقة) ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexShrink: 0 }}>
        <span style={{ fontSize: 12.5, fontWeight: 800, color: C.mutedFg }}>التحصيل:</span>

        {/* نقدي — أخضر زمردي مميز */}
        <Method
          m="CASH"
          Icon={Banknote}
          label="نقدي"
          active={!splitMode && method === "CASH"}
          onClick={() => setMethod("CASH")}
          activeColor="#0e7a5f"
          activeGradient="linear-gradient(135deg, #0e7a5f, #0a6b53)"
          activeBorder="#0a6b53"
          shadowColor="rgba(10, 107, 83, 0.35)"
        />

        {/* بطاقة — أزرق مميز */}
        <Method
          m="CARD"
          Icon={CreditCard}
          label="بطاقة"
          active={!splitMode && method === "CARD"}
          onClick={() => setMethod("CARD")}
          activeColor="#2563eb"
          activeGradient="linear-gradient(135deg, #2563eb, #1d4ed8)"
          activeBorder="#1d4ed8"
          shadowColor="rgba(37, 99, 235, 0.35)"
        />

        {onToggleSplitMode && !editingInvoice && (
          <button
            type="button"
            onClick={onToggleSplitMode}
            data-testid="print-pos-toggle-split-payment"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              height: 42,
              minHeight: 0,
              padding: "0 14px",
              borderRadius: 9,
              border: splitMode ? `2px solid ${C.primary}` : `1.5px dashed ${C.border}`,
              background: splitMode ? C.primary : C.muted,
              color: splitMode ? C.primaryFg : C.fg,
              fontWeight: 900,
              fontSize: 13,
              cursor: "pointer",
              fontFamily: "inherit",
              whiteSpace: "nowrap",
            }}
          >
            <span>{splitMode ? "إلغاء التقسيم" : "تقسيم الدفع"}</span>
          </button>
        )}

        {!splitMode && method !== "CASH" && (
          <div style={{ flexShrink: 0, minWidth: 180 }}>
            <PaymentReferenceField
              value={paymentRef}
              onChange={setPaymentRef}
              method={method}
              confirmed={externalPaymentConfirmed}
              confirming={externalPaymentPending}
              onConfirm={onConfirmExternalPayment}
              inputId="print-pos-bottom-ref"
              colors={{
                border: C.border,
                muted: C.muted,
                mutedFg: C.mutedFg,
                fg: C.fg,
                amber: C.amber,
                success: C.success,
              }}
            />
          </div>
        )}
      </div>

      {/* تنبيه سعر يدوي إن وُجد */}
      {cartLen > 0 && hasZeroLine && (
        <div style={{ display: "flex", alignItems: "center", gap: 4, color: C.amber, fontSize: "var(--text-xs)", fontWeight: 700 }}>
          <Pencil size={11} aria-hidden />
          <span>أدخل سعراً للخدمات اليدوية</span>
        </div>
      )}

      {/* مساحة مرنة */}
      <div style={{ flex: 1, minWidth: 10 }} />

      {/* ── اليسار: أزرار العمليات والدفع أكبر وأبرز وملونة ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {!editingInvoice && (
          <>
            {/* الدفع عند الاستلام — أزرق سماوي داكن */}
            <button
              type="button"
              disabled={!canReserve || isPending}
              onClick={onReserve}
              title={
                isPending
                  ? ACTION_LABELS.saving
                  : !cartLen
                    ? "أضف خدمة أوّلاً"
                    : hasZeroLine
                      ? "أدخل سعراً للخدمات ذات السعر اليدوي"
                      : !hasCustomerInfo
                        ? "الدفع عند الاستلام يتطلب اسم أو هاتف الزبون أو اختيار عميل"
                        : "إنشاء فاتورة دفع عند الاستلام مع حفظ العربون إن وجد"
              }
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 42,
                minHeight: 0,
                padding: "0 16px",
                borderRadius: 9,
                border: canReserve ? "1.5px solid #0284c7" : `1.5px solid ${C.border}`,
                background: canReserve
                  ? "linear-gradient(135deg, #0284c7, #0369a1)"
                  : C.muted,
                color: canReserve ? "#fff" : C.mutedFg,
                fontWeight: 800,
                fontSize: 13,
                cursor: canReserve ? "pointer" : "not-allowed",
                fontFamily: "inherit",
                whiteSpace: "nowrap",
                boxShadow: canReserve ? "0 2px 10px rgba(2, 132, 199, 0.35)" : "none",
                transition: "all 0.15s ease",
              }}
            >
              <Clock size={16} aria-hidden />
              <span>الدفع عند الاستلام</span>
            </button>

            {/* حفظ فقط — بدون طباعة إيصال */}
            {onSaveOnly && (
              <button
                type="button"
                disabled={!canSaveOnly}
                onClick={onSaveOnly}
                title={
                  isPending
                    ? ACTION_LABELS.saving
                    : saveOnlyDisabled
                      ? "البيع دون اتصال يتطلّب طباعة الإيصال المؤقت للزبون"
                      : !cartLen
                        ? "أضف خدمة أوّلاً"
                        : hasZeroLine
                          ? "أدخل سعراً للخدمات ذات السعر اليدوي"
                          : !effectiveExtConfirmed
                            ? "أكمل مرجع البطاقة وتأكيده"
                            : "حفظ الفاتورة في النظام بدون طباعة إيصال"
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 42,
                  minHeight: 0,
                  padding: "0 16px",
                  borderRadius: 9,
                  border: canSaveOnly ? `1.5px solid ${C.primary}` : `1.5px solid ${C.border}`,
                  background: canSaveOnly ? C.card : C.muted,
                  color: canSaveOnly ? C.fg : C.mutedFg,
                  fontWeight: 900,
                  fontSize: 13.5,
                  cursor: canSaveOnly ? "pointer" : "not-allowed",
                  fontFamily: "inherit",
                  whiteSpace: "nowrap",
                  transition: "all 0.15s ease",
                }}
              >
                <Save size={16} aria-hidden />
                <span>حفظ فقط</span>
              </button>
            )}
          </>
        )}

        {/* حفظ الفاتورة وطباعة الرئيسي — أخضر زمردي عريض وقوي */}
        <button
          type="button"
          disabled={!canPay || isPending}
          onClick={onPay}
          title={
            isPending
              ? ACTION_LABELS.saving
              : !cartLen
                ? "الفاتورة فارغة"
                : hasZeroLine
                  ? "أدخل سعراً للخدمات ذات السعر اليدوي"
                  : isOwing && customerId == null
                    ? "الآجل يحتاج عميلاً مسجلاً — أو اكمل المبلغ"
                    : !effectiveExtConfirmed && !editingInvoice
                      ? "أكمل مرجع البطاقة وتأكيده"
                      : editingInvoice
                        ? "اعتماد الفاتورة البديلة المعدلة وإغلاق السابقة"
                        : `حفظ الفاتورة وطباعة (F4) — ${fmt(grandDue)} د.ع`
          }
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 7,
            height: 46,
            minHeight: 0,
            padding: "0 24px",
            borderRadius: 10,
            border: canPay && !isPending
              ? (isOwing ? "1.5px solid #b45309" : "1.5px solid #047857")
              : "none",
            background: canPay && !isPending
              ? (editingInvoice
                  ? "linear-gradient(135deg, #10b981, #059669)"
                  : isOwing
                    ? "linear-gradient(135deg, #d97706, #b45309)"
                    : "linear-gradient(135deg, #10b981, #047857)")
              : C.muted,
            color: canPay && !isPending ? "#fff" : C.mutedFg,
            fontWeight: 900,
            fontSize: 15,
            cursor: canPay && !isPending ? "pointer" : "not-allowed",
            fontFamily: "inherit",
            boxShadow: canPay && !isPending
              ? (isOwing
                  ? "0 4px 14px rgba(217, 119, 6, 0.45)"
                  : "0 4px 14px rgba(16, 185, 129, 0.45)")
              : "none",
            whiteSpace: "nowrap",
            transition: "all 0.15s ease",
          }}
        >
          {isPending ? (
            "جارٍ…"
          ) : editingInvoice ? (
            <>
              <Check size={19} strokeWidth={3} aria-hidden />
              <span>اعتماد التعديل وطباعة</span>
            </>
          ) : isOwing && customerId != null ? (
            <>
              <Check size={19} strokeWidth={3} aria-hidden />
              <span>حفظ (آجل) وطباعة</span>
              <kbd
                style={{
                  background: "rgba(255,255,255,.28)",
                  color: "#fff",
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontFamily: "monospace",
                  fontSize: "var(--text-2xs)",
                  fontWeight: 800,
                  marginInlineStart: 4,
                }}
              >
                F4
              </kbd>
            </>
          ) : (
            <>
              <Check size={19} strokeWidth={3} aria-hidden />
              <span>حفظ الفاتورة وطباعة</span>
              <kbd
                style={{
                  background: "rgba(255,255,255,.28)",
                  color: "#fff",
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontFamily: "monospace",
                  fontSize: "var(--text-2xs)",
                  fontWeight: 800,
                  marginInlineStart: 4,
                }}
              >
                F4
              </kbd>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
