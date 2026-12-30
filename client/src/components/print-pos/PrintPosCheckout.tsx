import React from "react";
import { Pencil, Percent, Undo2, X } from "lucide-react";
import { D, round2, roundCashIQD } from "@/lib/money";
import { fmtDate, fmtDateTime, fmtTime } from "@/lib/date";
import { METHOD_LABEL } from "@/lib/paymentMethod";
import type { CheckoutChargesInput, InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { checkoutExtraPayload, checkoutExtraTotal, splitCombinedCashierPaid, UNDERPAID_EXTRA_CHARGES_ERROR } from "@/components/pos/checkoutExtraAmounts";
import { CASHIER_INVOICE_DISCOUNT_MAX_PCT, computeInvoiceDiscount, type Receipt } from "@/components/pos/posShared";
import { PrintCartList, type PrintCartLine as CartLine } from "@/components/print-pos/PrintCartList";
import type { RecipeLineSelectionWithMeta } from "@shared/recipeVariantSelection";

export function mapHeldOrderToPrintTabPatch(
  order: {
    id: number;
    invoiceNumber: string;
    total: string;
    paidAmount: string;
    paymentMethod?: string | null;
    discountAmount?: string | null;
    notes?: string | null;
    customerId: number | null;
    contactName?: string | null;
    contactPhone?: string | null;
    extraCharges?: InvoiceExtraChargesSummary | null;
    lines: Array<{
      productUnitId: number;
      variantId: number;
      itemNameSnapshot?: string | null;
      unitPrice: string | number;
      quantity: string | number;
      discountPercent?: string | number | null;
      recipeSelections?: RecipeLineSelectionWithMeta[];
    }>;
  },
  services: Array<{ productUnitId: number; variantId: number; productId: number; productName: string; unitName: string; sku: string; price: string; categoryId: number | null; categoryName: string | null }>,
  allocUid: () => number,
) {
  const lines: CartLine[] = order.lines.map((l) => {
    const matchedSvc = services.find((s) => s.productUnitId === l.productUnitId) ?? {
      productUnitId: l.productUnitId,
      variantId: l.variantId,
      productId: 0,
      productName: l.itemNameSnapshot || "خدمة طباعة",
      unitName: "خدمة",
      sku: "",
      price: String(l.unitPrice),
      categoryId: null,
      categoryName: null,
    };
    const discPct = Number(l.discountPercent || 0);
    return {
      uid: allocUid(),
      svc: matchedSvc as any,
      qty: Number(l.quantity),
      price: Number(l.unitPrice),
      ...(discPct > 0 ? { discountPercent: discPct.toFixed(2).replace(/\.?0+$/, "") } : {}),
      ...(l.recipeSelections?.length ? { recipeSelections: l.recipeSelections } : {}),
    };
  });
  let channel: "WALK_IN" | "WHATSAPP" | "TELEGRAM" | "PHONE" = "WALK_IN";
  if (order.notes?.includes("واتساب")) channel = "WHATSAPP";
  else if (order.notes?.includes("تليغرام")) channel = "TELEGRAM";
  else if (order.notes?.includes("هاتف")) channel = "PHONE";
  const discNum = Number(order.discountAmount || 0);
  return {
    cart: lines,
    customerId: order.customerId,
    contactName: order.contactName ?? "",
    contactPhone: order.contactPhone ?? "",
    channel,
    editingInvoice: { id: order.id, invoiceNumber: order.invoiceNumber, preCollected: order.paidAmount, originalTotal: order.total, paymentMethod: order.paymentMethod ?? null, extraCharges: order.extraCharges ?? null },
    editOverpayMode: "NET_ONLY" as PrintEditOverpayMode,
    payInput: "",
    selUid: lines[0]?.uid ?? null,
    invoiceDiscountType: (discNum > 0 ? "amount" : "percent") as "percent" | "amount",
    invoiceDiscountValue: discNum > 0 ? String(discNum) : "",
  };
}

export function computePrintPosTotals(
  cart: CartLine[],
  editingInvoice: EditingInvoiceInfo | null,
  invoiceDiscountType?: "percent" | "amount",
  invoiceDiscountValue?: string,
) {
  const rawTotalD = cart.reduce((sum, c) => {
    const gross = D(c.price).times(c.qty);
    const discPct = Number(c.discountPercent || 0);
    const net = discPct > 0 ? round2(gross.times(D(100).minus(discPct)).div(100)) : round2(gross);
    return sum.plus(net);
  }, D(0));
  const rawTotal = round2(rawTotalD).toNumber();
  const calc = computeInvoiceDiscount({
    subtotalD: rawTotalD,
    effectiveHeaderCapPctD: D(CASHIER_INVOICE_DISCOUNT_MAX_PCT),
    invoiceDiscountAllowed: rawTotal > 0,
    type: invoiceDiscountType ?? "percent",
    value: invoiceDiscountValue ?? "",
  });
  return {
    rawTotal,
    invoiceDiscountAmountD: calc.discountAmountD,
    invoiceDiscountAmount: calc.discountAmountD.toNumber(),
    total: round2(rawTotalD.minus(calc.discountAmountD)).toNumber(),
  };
}

export function resolveHeldPrintEditOverpay(input: {
  editingInvoice: EditingInvoiceInfo;
  total: number;
  additionalAmount?: string;
  editOverpayMode?: PrintEditOverpayMode;
  customerId: number | null;
  shiftId: number;
}): {
  error?: string;
  patch: {
    priorPaymentReceivedAmount?: string;
    overpayHandling?: "CREDIT" | "CASH_REFUND";
    overpayRefundShiftId?: number;
  };
} {
  const isReducedBelowPreCollected =
    !input.additionalAmount && D(input.total).lt(D(input.editingInvoice.preCollected ?? "0"));
  if (!isReducedBelowPreCollected) return { patch: {} };
  const resolvedOverpayMode: PrintEditOverpayMode = input.editOverpayMode ?? "NET_ONLY";
  if (resolvedOverpayMode === "CREDIT" && input.customerId == null) {
    return {
      error: "ترصيد الفرق يتطلّب اختيار عميل مسجّل، أو اختر «دفع الصافي فقط (بلا خروج نقدي)».",
      patch: {},
    };
  }
  if (
    resolvedOverpayMode === "CASH_REFUND" &&
    input.editingInvoice.paymentMethod &&
    input.editingInvoice.paymentMethod !== "CASH"
  ) {
    return {
      error: "لا يجوز صرف فرق الخصم نقداً من الدرج لأن الدفعة الأصلية غير نقدية؛ اختر «دفع الصافي فقط» أو «رصيد للعميل».",
      patch: {},
    };
  }
  if (resolvedOverpayMode === "NET_ONLY") {
    return { patch: { priorPaymentReceivedAmount: round2(D(input.total)).toFixed(2) } };
  }
  if (resolvedOverpayMode === "CREDIT") {
    return { patch: { overpayHandling: "CREDIT" } };
  }
  return { patch: { overpayHandling: "CASH_REFUND", overpayRefundShiftId: input.shiftId } };
}

export function computePrintEditFinancials(
  editingInvoice: EditingInvoiceInfo | null,
  total: number,
  extraCharges?: InvoiceExtraChargesSummary | null,
  extraTotalFallback = D(0),
) {
  const editExtra = editingInvoice?.extraCharges ?? extraCharges ?? null;
  const editExtraTotalD = editExtra ? D(editExtra.total || 0) : D(0);
  const editExtraPaidD = editExtra ? D(editExtra.paidAmount ?? 0) : D(0);
  const editExtraUnpaidD = editExtra
    ? (editExtra.unpaidAmount != null ? D(editExtra.unpaidAmount) : editExtraTotalD.minus(editExtraPaidD)).clamp(0, editExtraTotalD)
    : D(0);
  const effectiveExtraD = editingInvoice ? editExtraTotalD : extraTotalFallback;
  const editPreCollectedD = editingInvoice ? D(editingInvoice.preCollected || 0) : D(0);
  const editRemainingDueD = editingInvoice
    ? D(Math.max(0, D(total).minus(editPreCollectedD).toNumber()))
    : D(0);
  const editCombinedRemainingDueD = editingInvoice
    ? editRemainingDueD.plus(editExtraUnpaidD)
    : D(0);
  return {
    editExtra,
    editExtraTotalD,
    editExtraPaidD,
    editExtraUnpaidD,
    effectiveExtraD,
    editRemainingDueD,
    editCombinedRemainingDueD,
  };
}

export function buildCorrectedPrintReceipt(input: {
  correctedInvoiceId: number;
  correctedInvoiceNumber: string;
  serverTotal: string | number;
  serverPaid?: string | number | null;
  serverExtraCharges?: InvoiceExtraChargesSummary | null;
  priorExtraCharges?: InvoiceExtraChargesSummary | null;
  preCollected?: string;
  additionalPayInput?: string;
  cart: CartLine[];
  rawTotal: number;
  invoiceDiscountAmount: number;
  cashierName?: string;
  customerName?: string;
  customerPhone?: string;
  shiftId: number | null;
  method: PaymentMethod;
}): { receipt: Receipt; grandTotal: number } {
  const now = new Date();
  const resolvedExtra = input.serverExtraCharges ?? input.priorExtraCharges ?? null;
  const resolvedExtraTotalD = resolvedExtra ? D(resolvedExtra.total || 0) : D(0);
  const resolvedExtraPaidD = resolvedExtra ? D(resolvedExtra.paidAmount ?? 0) : D(0);
  const resolvedExtraUnpaidD = resolvedExtra
    ? (resolvedExtra.unpaidAmount != null ? D(resolvedExtra.unpaidAmount) : resolvedExtraTotalD.minus(resolvedExtraPaidD)).clamp(0, resolvedExtraTotalD)
    : D(0);
  const goodsTotalNum = Number(input.serverTotal);
  const goodsPaidNum = input.serverPaid != null
    ? Number(input.serverPaid)
    : Number(input.preCollected || 0) + Number(input.additionalPayInput || 0);
  const receipt: Receipt = {
    invoiceId: input.correctedInvoiceId,
    invoiceNumber: input.correctedInvoiceNumber,
    num: input.correctedInvoiceNumber,
    date: fmtDateTime(now),
    printDate: fmtDate(now),
    printTime: fmtTime(now),
    cashierName: input.cashierName,
    customerName: input.customerName,
    customerPhone: input.customerPhone,
    shiftId: input.shiftId,
    lines: input.cart.map((c) => {
      const pct = Math.max(0, Math.min(100, Number(c.discountPercent || 0)));
      const gross = D(c.price).times(c.qty);
      const net = pct > 0 ? round2(gross.times(D(100).minus(pct)).div(100)).toNumber() : round2(gross).toNumber();
      return {
        name: c.svc.productName,
        unit: c.svc.unitName,
        qty: c.qty,
        price: c.price,
        ...(pct > 0 ? { disc: pct } : {}),
        total: net,
      };
    }),
    subtotal: input.rawTotal,
    ...(input.invoiceDiscountAmount > 0 ? { invoiceDiscount: input.invoiceDiscountAmount } : {}),
    cashRounding: 0,
    total: goodsTotalNum,
    received: goodsPaidNum,
    change: 0,
    credit: Math.max(0, goodsTotalNum - goodsPaidNum),
    method: METHOD_LABEL[input.method],
    methodCode: input.method,
    isCredit: goodsTotalNum + resolvedExtraUnpaidD.toNumber() > goodsPaidNum,
    ...(resolvedExtra ? { extraCharges: resolvedExtra } : {}),
  };
  return { receipt, grandTotal: round2(D(goodsTotalNum).plus(resolvedExtraTotalD)).toNumber() };
}

export function preparePrintSingleSubmit(input: {
  tabId: number;
  payInput: string;
  method: PaymentMethod;
  extraCharges?: CheckoutChargesInput;
  total: number;
  rawTotal: number;
  invoiceDiscountAmount: number;
  forceFullPayment: boolean;
  implicitFull: boolean;
  isReservation: boolean;
  confirmedForAmount: boolean;
  customerId: number | null;
  contactName: string;
  contactPhone: string;
  selectedCustomerName?: string;
  selectedCustomerPhone?: string;
  cart: CartLine[];
  externalAttemptId?: number | null;
}): { error?: string; pendingSnapshot?: any; upfrontExtraD?: ReturnType<typeof D>; cashFull?: boolean; hasUpfrontPayment?: boolean; goodsPaymentAmount?: string } {
  const extraChargeD = checkoutExtraTotal(input.extraCharges);
  const rawGoodsTotal = input.total;
  const roundedCashGoods =
    input.method === "CASH" && !input.isReservation
      ? roundCashIQD(rawGoodsTotal).toNumber()
      : rawGoodsTotal;
  const trimmedPay = input.forceFullPayment ? "" : input.payInput.trim();
  const useCashRoundedSplit =
    input.method === "CASH" &&
    !input.isReservation &&
    (input.implicitFull ||
      (trimmedPay !== "" &&
        /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmedPay) &&
        D(trimmedPay).gte(D(roundedCashGoods).plus(extraChargeD))));
  const splitGoodsDue = useCashRoundedSplit ? roundedCashGoods : rawGoodsTotal;
  const submitSplit = splitCombinedCashierPaid({
    payInput: input.forceFullPayment ? "" : input.payInput,
    extraCharges: input.extraCharges,
    goodsDue: splitGoodsDue.toFixed(2),
    codMode: input.isReservation,
  });
  if (submitSplit.underpaidExtra) return { error: UNDERPAID_EXTRA_CHARGES_ERROR };
  const upfrontGoodsD = input.implicitFull ? D(splitGoodsDue) : submitSplit.goodsTenderD;
  const upfrontExtraD = input.implicitFull ? extraChargeD : submitSplit.extraTenderD;
  const hasUpfrontPayment = upfrontGoodsD.gt(0) || upfrontExtraD.gt(0);
  if (input.method !== "CASH" && hasUpfrontPayment && !input.confirmedForAmount) {
    return { error: "أدخل مرجع العملية وثبّت نجاح الدفع لدى المزوّد للمبلغ الحالي قبل الإتمام." };
  }
  const appliedGoodsPaid = Math.min(upfrontGoodsD.toNumber(), splitGoodsDue);
  const isCredit = !input.implicitFull && !input.isReservation && appliedGoodsPaid < splitGoodsDue;
  if (input.isReservation) {
    if (input.customerId == null && !input.contactName.trim() && !input.contactPhone.trim()) {
      return { error: "الدفع عند الاستلام يتطلّب تحديد عميل مسجل أو إدخال اسم/هاتف الزبون." };
    }
  } else if (isCredit && input.customerId == null) {
    return { error: "البيع الآجل يتطلّب اختيار عميل مسجّل ذو ذمة وحساب." };
  }
  const cashFull = useCashRoundedSplit && !isCredit && !input.isReservation;
  const goodsPaymentAmount = cashFull ? upfrontGoodsD.toFixed(2) : D(appliedGoodsPaid).toFixed(2);
  const finalTotal = cashFull ? roundedCashGoods : rawGoodsTotal;
  const isZeroUpfront = appliedGoodsPaid <= 0 && upfrontExtraD.lte(0);
  const paymentMode: "COD" | "CREDIT" | "PREPAID" = input.isReservation
    ? "COD"
    : isCredit
      ? "CREDIT"
      : "PREPAID";
  const methodLabel = isZeroUpfront
    ? input.isReservation
      ? "الدفع عند الاستلام"
      : "آجل"
    : METHOD_LABEL[input.method];
  const tenderedGoodsNum = (input.implicitFull ? upfrontGoodsD : submitSplit.goodsTenderD).toNumber();
  return {
    upfrontExtraD,
    cashFull,
    hasUpfrontPayment,
    goodsPaymentAmount,
    pendingSnapshot: {
      tabId: input.tabId,
      extraChargesSnapshot: input.extraCharges,
      lines: input.cart.map((c) => {
        const pct = Math.max(0, Math.min(100, Number(c.discountPercent || 0)));
        const gross = D(c.price).times(c.qty);
        const net = pct > 0 ? round2(gross.times(D(100).minus(pct)).div(100)).toNumber() : round2(gross).toNumber();
        return {
          name: c.svc.productName,
          unit: c.svc.unitName,
          qty: c.qty,
          price: c.price,
          ...(pct > 0 ? { disc: pct } : {}),
          total: net,
        };
      }),
      customerName: input.selectedCustomerName ?? (input.contactName.trim() || undefined),
      customerPhone: input.contactPhone.trim() || input.selectedCustomerPhone || undefined,
      method: input.method,
      methodLabel,
      paymentMode,
      cashTotal: finalTotal,
      rawTotal: input.rawTotal,
      ...(input.invoiceDiscountAmount > 0 ? { invoiceDiscount: input.invoiceDiscountAmount } : {}),
      cashRounding: cashFull ? roundedCashGoods - rawGoodsTotal : 0,
      received: input.isReservation || isCredit ? appliedGoodsPaid : finalTotal,
      change: input.isReservation || isCredit ? 0 : Math.max(0, tenderedGoodsNum - finalTotal),
      credit: input.isReservation || isCredit ? Math.max(0, input.total - appliedGoodsPaid) : 0,
      isCredit: Boolean(isCredit || input.isReservation),
    },
  };
}
export { checkoutExtraPayload };

export type PaymentMethod = "CASH" | "CARD" | "TRANSFER" | "WALLET";
export type PrintEditOverpayMode = "NET_ONLY" | "CREDIT" | "CASH_REFUND";

export type EditingInvoiceInfo = {
  id: number;
  invoiceNumber: string;
  preCollected: string;
  originalTotal: string;
  paymentMethod?: string | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
};

export interface CheckoutProps {
  extraChargesSlot?: React.ReactNode;
  C: any;
  cart: CartLine[];
  total: number;
  selUid: number | null;
  setSelUid: (id: number | null) => void;
  changeQty: (uid: number, q: number) => void;
  removeRow: (uid: number) => void;
  onClear: () => void;
  setPrice: (uid: number, p: number) => void;
  editPriceUid: number | null;
  setEditPriceUid: (id: number | null) => void;
  customerId: number | null;
  setCustomerId: (id: number | null) => void;
  editingInvoice: EditingInvoiceInfo | null;
  editOverpayMode?: PrintEditOverpayMode;
  onEditOverpayModeChange?: (mode: PrintEditOverpayMode) => void;
  onCancelEdit: () => void;
  addTick: number;
  subtotal?: number;
  invoiceDiscountType?: "percent" | "amount";
  invoiceDiscountValue?: string;
  invoiceDiscountAmount?: number;
  invoiceDiscountMaxPct?: number;
  onInvoiceDiscountChange?: (type: "percent" | "amount", value: string) => void;
  customizableVariantIds?: ReadonlySet<number>;
  onChangeRecipeSelections?: (line: CartLine) => void;
}

const fmt = (n: number) => Number(n || 0).toLocaleString("en-US");

export function CheckoutColumn(props: CheckoutProps) {
  return (
    <div style={{ width: 440, flexShrink: 0, display: "flex", flexDirection: "column", gap: 6, minHeight: 0, height: "100%" }}>
      {props.editingInvoice && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 12px",
            background: "rgba(245, 158, 11, 0.12)",
            border: "1.5px solid var(--sem-warn, #f59e0b)",
            borderRadius: 10,
            fontSize: 12.5,
            fontWeight: 800,
            color: "var(--sem-warn, #d97706)",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Pencil size={15} />
            <span>
              وضع تعديل طلب محجوز #{props.editingInvoice.invoiceNumber}
              {Number(props.editingInvoice.preCollected) > 0 && (
                <span style={{ marginInlineStart: 4, fontWeight: 700, color: props.C.fg }}>
                  (عربون محوّل: {fmt(Number(props.editingInvoice.preCollected))}{" "} د.ع)
                </span>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={props.onCancelEdit}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "3px 8px",
              borderRadius: 6,
              border: "1px solid var(--sem-warn, #f59e0b)",
              background: props.C.card,
              color: props.C.fg,
              fontSize: "var(--text-xs)",
              fontWeight: 800,
              cursor: "pointer",
            }}
          >
            <Undo2 aria-hidden size={12} />
            إلغاء التعديل
          </button>
        </div>
      )}
      {props.editingInvoice?.extraCharges && D(props.editingInvoice.extraCharges.total || 0).gt(0) && (
        <div
          style={{
            padding: "6px 10px",
            borderRadius: 8,
            border: `1px solid ${props.C.border}`,
            background: props.C.muted,
            fontSize: "var(--text-xs)",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 800, marginBottom: 2 }}>
            <span>أجور إضافية محفوظة على الفاتورة</span>
            <span dir="ltr">{fmt(Number(props.editingInvoice.extraCharges.total))} د.ع</span>
          </div>
          {props.editingInvoice.extraCharges.lines.map((line, idx) => (
            <div key={idx} style={{ display: "flex", justifyContent: "space-between", color: props.C.mutedFg }}>
              <span>• {line.description}</span>
              <span dir="ltr">{fmt(Number(line.amount))} د.ع</span>
            </div>
          ))}
        </div>
      )}
      <PrintCartList
        C={props.C}
        cart={props.cart}
        selUid={props.selUid}
        setSelUid={props.setSelUid}
        changeQty={props.changeQty}
        removeRow={props.removeRow}
        onClear={props.onClear}
        setPrice={props.setPrice}
        editPriceUid={props.editPriceUid}
        setEditPriceUid={props.setEditPriceUid}
        customerId={props.customerId}
        setCustomerId={props.setCustomerId}
        addTick={props.addTick}
        customizableVariantIds={props.customizableVariantIds}
        onChangeRecipeSelections={props.onChangeRecipeSelections}
      />
      {props.onInvoiceDiscountChange && (props.subtotal ?? 0) > 0 && (() => {
        const mode = props.invoiceDiscountType ?? "percent";
        const val = props.invoiceDiscountValue ?? "";
        const discAmt = props.invoiceDiscountAmount ?? 0;
        const maxPct = props.invoiceDiscountMaxPct ?? 15;
        return (
          <div
            role="group"
            aria-label="خصم على الفاتورة"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 10px",
              borderRadius: 10,
              border: `1.5px ${discAmt > 0 ? "solid" : "dashed"} ${discAmt > 0 ? props.C.amber : props.C.border}`,
              background: discAmt > 0 ? "var(--sem-warn-bg)" : props.C.card,
              flexShrink: 0,
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Percent aria-hidden size={13} />
              <span style={{ fontSize: 12, fontWeight: 800 }}>خصم فاتورة</span>
              <input
                type="text"
                inputMode="decimal"
                dir="ltr"
                value={val}
                placeholder="0"
                aria-label={mode === "percent" ? "نسبة خصم الفاتورة" : "مبلغ خصم الفاتورة"}
                onChange={(e) => {
                  const norm = e.target.value.replace(/[،,]/g, ".");
                  if (norm === "") {
                    props.onInvoiceDiscountChange!(mode, "");
                    return;
                  }
                  if (!/^\d+\.?\d*$|^\d*\.\d+$/.test(norm)) return;
                  props.onInvoiceDiscountChange!(mode, norm);
                }}
                style={{
                  width: mode === "percent" ? 44 : 74,
                  textAlign: "center",
                  fontSize: 13,
                  fontWeight: 900,
                  background: "transparent",
                  border: `1px solid ${props.C.border}`,
                  borderRadius: 6,
                  padding: "2px 4px",
                  outline: "none",
                }}
              />
              <div
                role="group"
                aria-label="نوع خصم الفاتورة"
                style={{ display: "inline-flex", border: `1px solid ${props.C.border}`, borderRadius: 6, overflow: "hidden" }}
              >
                <button
                  type="button"
                  aria-pressed={mode === "percent"}
                  onClick={() => {
                    if (mode === "percent") return;
                    const nextPct = (props.subtotal ?? 0) > 0 && discAmt > 0
                      ? Math.min(maxPct, (discAmt / (props.subtotal ?? 1)) * 100).toFixed(2).replace(/\.?0+$/, "")
                      : "";
                    props.onInvoiceDiscountChange!("percent", nextPct);
                  }}
                  style={{
                    padding: "2px 7px",
                    fontSize: "var(--text-xs)",
                    fontWeight: 800,
                    border: "none",
                    cursor: "pointer",
                    background: mode === "percent" ? props.C.primary : "transparent",
                    color: mode === "percent" ? props.C.primaryFg : props.C.mutedFg,
                  }}
                >
                  %
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "amount"}
                  onClick={() => {
                    if (mode === "amount") return;
                    props.onInvoiceDiscountChange!("amount", discAmt > 0 ? String(discAmt) : "");
                  }}
                  style={{
                    padding: "2px 7px",
                    fontSize: "var(--text-xs)",
                    fontWeight: 800,
                    border: "none",
                    cursor: "pointer",
                    background: mode === "amount" ? props.C.primary : "transparent",
                    color: mode === "amount" ? props.C.primaryFg : props.C.mutedFg,
                  }}
                >
                  د.ع
                </button>
              </div>
            </div>
            {discAmt > 0 && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span dir="ltr" style={{ fontSize: 12, fontWeight: 900, color: props.C.amber }}>
                  −{fmt(discAmt)} د.ع
                </span>
                <button
                  type="button"
                  aria-label="إزالة خصم الفاتورة"
                  onClick={() => props.onInvoiceDiscountChange!(mode, "")}
                  style={{ background: "none", border: "none", cursor: "pointer", color: props.C.mutedFg, display: "inline-flex" }}
                >
                  <X aria-hidden size={13} />
                </button>
              </div>
            )}
          </div>
        );
      })()}
      {props.editingInvoice && D(props.total).lt(D(props.editingInvoice.preCollected || 0)) && (() => {
        const overpayD = round2(D(props.editingInvoice.preCollected || 0).minus(D(props.total)));
        const mode = props.editOverpayMode ?? "NET_ONLY";
        const canCashRefund = props.editingInvoice.paymentMethod !== "CARD";
        const canCredit = props.customerId != null;
        return (
          <div
            role="group"
            aria-label="معالجة فرق تخفيض/خصم الطلب المحجوز"
            style={{
              padding: "7px 10px",
              borderRadius: 10,
              border: `1.5px solid ${props.C.primary}`,
              background: props.C.primarySoft,
              fontSize: "var(--text-xs)",
              flexShrink: 0,
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 800 }}>
              <span>الإجمالي أقل من المسجَّل بـ {fmt(overpayD.toNumber())} د.ع</span>
              <span style={{ color: props.C.primary }}>كيف يُعالَج الفرق؟</span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              <button
                type="button"
                aria-pressed={mode === "NET_ONLY"}
                onClick={() => props.onEditOverpayModeChange?.("NET_ONLY")}
                style={{
                  flex: "1 1 auto",
                  padding: "4px 8px",
                  borderRadius: 7,
                  border: `1px solid ${mode === "NET_ONLY" ? props.C.primary : props.C.border}`,
                  background: mode === "NET_ONLY" ? props.C.primary : props.C.card,
                  color: mode === "NET_ONLY" ? props.C.primaryFg : props.C.fg,
                  fontSize: "var(--text-xs)",
                  fontWeight: 800,
                  cursor: "pointer",
                }}
              >
                دفع الصافي فقط (بلا خروج نقدي)
              </button>
              <button
                type="button"
                disabled={!canCredit}
                aria-pressed={mode === "CREDIT"}
                onClick={() => canCredit && props.onEditOverpayModeChange?.("CREDIT")}
                title={canCredit ? "ترصيد الفرق لحساب العميل" : "اختر عميلاً مسجّلاً أولاً"}
                style={{
                  padding: "4px 8px",
                  borderRadius: 7,
                  border: `1px solid ${mode === "CREDIT" ? props.C.primary : props.C.border}`,
                  background: mode === "CREDIT" ? props.C.primary : props.C.card,
                  color: mode === "CREDIT" ? props.C.primaryFg : props.C.fg,
                  opacity: canCredit ? 1 : 0.45,
                  fontSize: "var(--text-xs)",
                  fontWeight: 800,
                  cursor: canCredit ? "pointer" : "not-allowed",
                }}
              >
                رصيد للعميل
              </button>
              <button
                type="button"
                disabled={!canCashRefund}
                aria-pressed={mode === "CASH_REFUND"}
                onClick={() => canCashRefund && props.onEditOverpayModeChange?.("CASH_REFUND")}
                title={canCashRefund ? "ردّ الفرق نقداً من الدرج الآن" : "غير متاح لأن الدفعة الأصلية بالبطاقة ولم تدخل الدرج"}
                style={{
                  padding: "4px 8px",
                  borderRadius: 7,
                  border: `1px solid ${mode === "CASH_REFUND" ? props.C.amber : props.C.border}`,
                  background: mode === "CASH_REFUND" ? props.C.amber : props.C.card,
                  color: mode === "CASH_REFUND" ? "#fff" : props.C.fg,
                  opacity: canCashRefund ? 1 : 0.45,
                  fontSize: "var(--text-xs)",
                  fontWeight: 800,
                  cursor: canCashRefund ? "pointer" : "not-allowed",
                }}
              >
                ردّ نقداً من الدرج
              </button>
            </div>
          </div>
        );
      })()}
      {props.extraChargesSlot}
    </div>
  );
}
