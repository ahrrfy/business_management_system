// منطقة الفعل في لوحة الدفع: الباقي/المتبقي + زرّا الدفع.
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { Check, Save, Split } from "lucide-react";
import { CopyButton } from "@/components/CopyButton";
import { ACTION_LABELS } from "@shared/actionLabels";
import { type PaymentMethod, type FluidFn, fmt, type PosColors as C } from "./posShared";

export interface PaymentActionsProps {
  C: C;
  dense: boolean;
  ultra: boolean;
  fluid: FluidFn;
  total: number;
  cartLen: number;
  payInput: string;
  isChange: boolean; isOwing: boolean;
  change: number; credit: number;
  showQuickPay?: boolean;
  canPay: boolean; isPending: boolean; hasCustomer: boolean;
  isCreditBlocked?: boolean;
  method: PaymentMethod;
  externalPaymentConfirmed: boolean;
  onPay: () => void; onQuickPay?: () => void;
  onSaveOnly?: () => void;
  saveOnlyDisabled?: boolean;
  saveOnlyDisabledReason?: string;
  /** م١ PR-B — وضع «توصيل» (COD): المتبقّي يُحصَّل عند التسليم لا آجلاً؛ يغيّر نصوص المؤشّر والزرّ فقط. */
  codMode?: boolean;
  /** استكمال المتبقي بطريقة دفع ثانية (نقدي + بطاقة) عند إدخال مبلغ جزئي */
  onEnableSplit?: () => void;
}

/** منطقة الفعل — خارج التمرير ولا تنكمش: الباقي/المتبقي + زرّا الحفظ والطباعة + تلميح الاختصارات. */
export function PaymentActions({ C, dense, ultra, fluid, total, cartLen, payInput, isChange, isOwing, change, credit, canPay, isPending, hasCustomer, isCreditBlocked = false, method, externalPaymentConfirmed, onPay, onSaveOnly, saveOnlyDisabled = false, saveOnlyDisabledReason, codMode = false, onEnableSplit }: PaymentActionsProps) {
  const isZeroPay = payInput.trim() !== "" && Number(payInput) === 0;
  const canSaveOnly = canPay && !isPending && !saveOnlyDisabled;

  return (
    <div style={{ flexShrink: 0, background: C.card }}>

    {/* Change / owing indicator */}
    <div style={{ borderTop: `1px solid ${C.border}`, padding: "4px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: ultra ? 28 : 36, flexShrink: 0 }}>
      {!cartLen && <span style={{ fontSize: 13, color: C.mutedFg }}>أضف منتجات للبدء</span>}
      {cartLen > 0 && !payInput && <span style={{ fontSize: 12.5, color: C.mutedFg }}>{codMode ? `يُحصَّل عند التسليم — ${fmt(total)} د.ع (لا قبضَ الآن)` : "أدخل المبلغ أو اضغط «حفظ الفاتورة وطباعة» للدفع الكامل"}</span>}
      {cartLen > 0 && !!payInput && isChange && (
        <>
          <span style={{ fontSize: 13.5, color: C.mutedFg, fontWeight: 600 }}>الباقي للعميل</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span style={{ fontSize: 22, fontWeight: 900, color: "var(--pos-primary-ink, var(--pos-success))", direction: "ltr" }}>{fmt(change)} <span style={{ fontSize: 12.5, fontWeight: 500, color: C.mutedFg }}>د.ع</span></span>
            <CopyButton value={change} title="نسخ الباقي" successMessage="تم نسخ الباقي" />
          </span>
        </>
      )}
      {cartLen > 0 && !!payInput && isOwing && (
        <>
          <span style={{ fontSize: 13.5, color: isCreditBlocked && !codMode ? "var(--pos-danger-ink, var(--pos-danger))" : "var(--pos-amber-ink, var(--pos-amber))", fontWeight: 600 }}>
            {codMode ? "المتبقّي يُحصَّل عند التسليم" : (isCreditBlocked ? "العميل نقديّ فقط (لا يقبل الآجل وفق بطاقته)" : (isZeroPay ? "كامل الفاتورة ذمة على العميل" : "المتبقي للدفع"))}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span style={{ fontSize: 22, fontWeight: 900, color: isCreditBlocked && !codMode ? "var(--pos-danger-ink, var(--pos-danger))" : "var(--pos-amber-ink, var(--pos-amber))", direction: "ltr" }}>{fmt(credit)} <span style={{ fontSize: 12.5, fontWeight: 500 }}>د.ع</span></span>
            <CopyButton value={credit} title="نسخ المتبقي" successMessage="تم نسخ المتبقي" />
          </span>
        </>
      )}
    </div>

    {cartLen > 0 && !!payInput && !isZeroPay && isOwing && credit > 0 && !codMode && onEnableSplit && (
      <div style={{ padding: "2px 11px 4px", flexShrink: 0 }}>
        <button
          type="button"
          onClick={onEnableSplit}
          data-testid="pos-complete-remaining-split"
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            height: ultra ? 28 : 32,
            padding: "0 10px",
            borderRadius: 7,
            border: `1.5px solid ${C.primary}`,
            background: C.primarySoft,
            color: "var(--pos-primary-ink, var(--pos-primary))",
            fontFamily: "inherit",
            fontSize: dense ? 11.5 : 12.5,
            fontWeight: 800,
            cursor: "pointer",
          }}
        >
          <Split aria-hidden size={14} />
          <span>
            {method === "CASH"
              ? `استكمال المتبقي (${fmt(credit)} د.ع) بالبطاقة`
              : `استكمال المتبقي (${fmt(credit)} د.ع) نقداً`}
          </span>
        </button>
      </div>
    )}

    <div style={{ padding: "4px 11px 8px", flexShrink: 0, display: "flex", flexDirection: "row", gap: 6 }}>
      {onSaveOnly && (
        <button
          type="button"
          disabled={!canSaveOnly}
          onClick={() => onSaveOnly()}
          title={
            isPending ? ACTION_LABELS.saving :
            saveOnlyDisabled && saveOnlyDisabledReason ? saveOnlyDisabledReason :
            !cartLen ? "أضف منتجاً أوّلاً" :
            isOwing && !hasCustomer ? "الدفعة الجزئيّة (الآجل) تحتاج عميلاً مرتبطاً — أو حصّل المبلغ كاملاً" :
            method !== "CASH" && !externalPaymentConfirmed ? "أكمل مرجع البطاقة وتأكيده" :
            !canPay ? "أكمل بيانات الدفع" :
            "حفظ الفاتورة في النظام بدون طباعة إيصال"
          }
          style={{
            width: dense ? 98 : 112, flexShrink: 0,
            height: fluid(44, 5.6, 52),
            background: canSaveOnly ? C.card : C.muted,
            color: canSaveOnly ? C.fg : C.mutedFg,
            border: `1.5px solid ${canSaveOnly ? C.primary : C.border}`,
            borderRadius: 9, fontFamily: "inherit", fontSize: dense ? 12 : 13, fontWeight: 900,
            cursor: canSaveOnly ? "pointer" : "not-allowed",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
            transition: "background .1s, color .1s, border-color .1s",
          }}>
          <Save aria-hidden size={15} />حفظ فقط
        </button>
      )}

      <button
        type="button"
        disabled={!canPay || isPending}
        onClick={() => onPay()}
        title={
          isPending ? ACTION_LABELS.saving :
          !cartLen ? "أضف منتجاً أوّلاً" :
          isOwing && !hasCustomer ? "الدفعة الجزئيّة (الآجل) تحتاج عميلاً مرتبطاً — أو حصّل المبلغ كاملاً" :
          method !== "CASH" && !externalPaymentConfirmed ? "أكمل مرجع البطاقة وتأكيده" :
          !canPay ? "أكمل بيانات الدفع" :
          codMode ? `حفظ الطلب وإسناده للتوصيل وطباعة — ${fmt(total)} د.ع` : (isOwing && isZeroPay ? `حفظ الفاتورة بالآجل وطباعة — ${fmt(total)} د.ع` : `حفظ الفاتورة وطباعة (F4) — ${fmt(total)} د.ع`)
        }
        style={{
          flex: 1, minWidth: 0,
          height: fluid(44, 5.6, 52),
          background: canPay && !isPending ? C.success : C.muted,
          color: canPay && !isPending ? "#fff" : C.mutedFg,
          border: "none", borderRadius: 9, fontFamily: "inherit", fontSize: dense ? 13 : 14, fontWeight: 900,
          cursor: canPay && !isPending ? "pointer" : "not-allowed",
          display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          boxShadow: canPay && !isPending ? `0 3px 12px color-mix(in oklch, ${C.success} 30%, transparent)` : "none",
          transition: "background .1s, color .1s, box-shadow .1s",
        }}>
        {isPending
          ? "جارٍ…"
          : !cartLen
            ? "السلة فارغة"
            : <><Check aria-hidden size={17} strokeWidth={3} /> <span>{codMode ? "حفظ وإسناد وطباعة" : (isOwing && isZeroPay ? "حفظ (آجل) وطباعة" : "حفظ الفاتورة وطباعة")}</span></>}
      </button>
    </div>

    <div style={{ textAlign: "center", padding: dense ? "0 11px 4px" : "0 11px 8px", fontSize: dense ? 9.5 : 10.5, color: C.mutedFg, flexShrink: 0 }}>F4 حفظ وطباعة · F2 للبحث · F9 طباعة · F12 تفريغ</div>

    </div>
  );
}
