import type { BarcodeSet } from "@shared/barcodeTypes";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { invoiceDeliveryCollection } from "@shared/invoiceDeliveryCollection";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";
import Decimal from "decimal.js";
import { D } from "@/lib/money";
import { paymentMethodProse } from "@shared/terms";
import { publicVerificationOrigin } from "@/lib/siteHosts";
import { fmtBaghdadDateTime } from "../date";
import { paymentMethodLabel } from "../paymentMethod";
import { fmt } from "./brand";
import {
  printDoc,
  type PrintDoc,
  type PrintResult,
  type PrintWindowOptions,
} from "./print";
import {
  invoicePrintAmounts,
  normalizePrintedExtraCharges,
} from "./receiptLayoutInvoiceAmounts";
import {
  preopenShippingLabelWindow,
  printShippingLabel,
  resolveShippingLabelPaymentState,
  type ShippingLabelData,
  type ShippingLabelItem,
} from "./shippingLabel";
import { formatArabicMoneyWords } from "./tafqit";

function safeCode128(ref: string | null | undefined, displayLabel: string): BarcodeSet | undefined {
  const clean = (ref ?? "").trim();
  if (!clean || !/^[\x20-\x7E]+$/.test(clean)) return undefined;
  return {
    barcode128: clean,
    qrPayload: "",
    displayLabel,
  };
}

function stamp(d?: Date | string | null): string {
  return fmtBaghdadDateTime(d ?? new Date());
}

function moneyText(v: string | number | null | undefined): string {
  return `${fmt(D(v ?? 0).toFixed(2))} د.ع`;
}

export interface DeliveryFeePaymentReceiptData {
  voucherNumber?: string | null;
  partyName: string;
  amount: string | number;
  paymentMethod?: string | null;
  consignmentNumbers?: string[];
  branchName?: string | null;
  cashierName?: string | null;
  shiftId?: number | string | null;
  notes?: string | null;
  paidAt?: Date | string | null;
}

export function buildDeliveryFeePaymentDoc(data: DeliveryFeePaymentReceiptData): PrintDoc {
  const amt = D(data.amount ?? 0).toFixed(2);
  const ref = data.voucherNumber?.trim() || null;
  const parcels = (data.consignmentNumbers ?? []).filter(Boolean);
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "سند صرف أجور التوصيل",
    subtitle: ref ? `رقم السند: ${ref}` : data.partyName,
    meta: [
      ref ? `رقم السند: ${ref}` : "",
      `جهة التوصيل: ${data.partyName}`,
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.shiftId != null ? `الوردية: ${data.shiftId}` : "",
      data.cashierName ? `أمين الصندوق: ${data.cashierName}` : "",
      data.paymentMethod ? `طريقة الصرف: ${paymentMethodLabel(data.paymentMethod)}` : "",
      `تاريخ الصرف: ${stamp(data.paidAt)}`,
      data.notes?.trim() ? `ملاحظات: ${data.notes.trim()}` : "",
    ].filter(Boolean),
    ...(parcels.length
      ? {
          columns: ["الطرد المشمول", "الحالة"],
          rows: parcels.map((cn) => [cn, "مشمول بالصرف"]),
        }
      : {}),
    totals: [
      ...(parcels.length ? [{ label: "عدد الطرود المشمولة", value: String(parcels.length) }] : []),
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      { label: "صافي الأجور المصروفة", value: moneyText(amt) },
    ],
    footer:
      "أقر أنا ممثل جهة التوصيل باستلام مبلغ الأجور أعلاه كاملاً.\n" +
      "المستلم: ___________________   التوقيع: ___________________",
    barcodeSet: safeCode128(ref, ref ? `سند صرف أجور ${ref}` : ""),
  };
}

export function printDeliveryFeePaymentReceipt(
  data: DeliveryFeePaymentReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDeliveryFeePaymentDoc(data), options);
}

export interface ShortfallSettlementVoucherData {
  kind?: "SETTLE_SHORTFALL" | "RECOVER_WRITEOFF";
  voucherNumber?: string | null;
  partyName: string;
  amount: string | number;
  actionType?: string | null;
  paymentMethod?: string | null;
  payments?: readonly TenderBreakdownLeg[];
  cashRemitted?: string | number | null;
  cardRemitted?: string | number | null;
  cardReference?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  branchName?: string | null;
  cashierName?: string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  reason?: string | null;
  createdAt?: Date | string | null;
}

const SHORTFALL_ACTION_LABEL_AR: Record<string, string> = {
  CASH: `سداد ${paymentMethodProse("CASH")} مباشر`,
  CARD: `سداد ${paymentMethodProse("CARD")}`,
  MIXED: `سداد ${paymentMethodProse("MIXED")}`,
  TRANSFER: `سداد ${paymentMethodProse("TRANSFER")}`,
  PAYROLL: "استقطاع من الراتب",
  PAYROLL_DEDUCT: "استقطاع من الراتب",
  PAYROLL_DEDUCTION: "استقطاع من الراتب",
  DEDUCT_FROM_FEES: "خصم من أجور مستحقة",
  FEE_OFFSET: "مقاصة من الأجور",
  SETTLE_SHORTFALL: "تسوية عجز تحصيل",
  RECOVER_WRITEOFF: "تحصيل دين معدوم مسترد",
  WRITE_OFF: "شطب إداري معتمد",
};

export function buildShortfallSettlementDoc(data: ShortfallSettlementVoucherData): PrintDoc {
  const amtD = D(data.amount ?? 0);
  const amt = amtD.toFixed(2);
  const isRecover = data.kind === "RECOVER_WRITEOFF";
  const hasPaidNow = amtD.gt(0);
  const ref = data.voucherNumber?.trim() || null;
  const actionLabel = data.actionType
    ? (SHORTFALL_ACTION_LABEL_AR[data.actionType.trim().toUpperCase()] ??
      (/^[A-Z0-9_]+$/.test(data.actionType.trim()) ? "تسوية مالية" : data.actionType))
    : "";

  const hasLegs = Boolean(data.payments && data.payments.length > 0);
  const legSummary = hasLegs ? summarizeTenderLegs(data.payments) : null;
  let cashD = D(0);
  let cardD = D(0);
  let cardRefs: string[] = [];
  let effectiveMethod = data.paymentMethod ?? "";
  let hasExplicitTenderSplit = false;

  if (legSummary && D(legSummary.grandTotal).gt(0)) {
    cashD = D(legSummary.cashTotal);
    cardD = D(legSummary.cardTotal).plus(D(legSummary.otherNonCashTotal));
    cardRefs = legSummary.cardReferences;
    effectiveMethod = legSummary.effectiveMethod;
    hasExplicitTenderSplit = cardD.gt(0);
  } else if (data.cashRemitted != null || data.cardRemitted != null) {
    cardD = Decimal.max(0, D(data.cardRemitted ?? 0));
    cashD =
      data.cashRemitted != null
        ? Decimal.max(0, D(data.cashRemitted))
        : Decimal.max(0, amtD.minus(cardD));
    if (data.cardReference?.trim()) cardRefs = [data.cardReference.trim()];
    effectiveMethod =
      cashD.gt(0) && cardD.gt(0) ? "MIXED" : cardD.gt(0) ? "CARD" : "CASH";
    hasExplicitTenderSplit = cardD.gt(0);
  } else if ((data.paymentMethod ?? "").trim().toUpperCase() === "CARD") {
    cashD = D(0);
    cardD = amtD;
    if (data.cardReference?.trim()) cardRefs = [data.cardReference.trim()];
    effectiveMethod = "CARD";
    hasExplicitTenderSplit = hasPaidNow;
  } else if ((data.paymentMethod ?? "").trim().toUpperCase() === "CASH") {
    cashD = amtD;
  }

  const cashLeg = data.payments?.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH" && D(leg.amount ?? 0).gt(0),
  );
  const effectiveBucket = cashLeg?.cashBucket ?? data.cashBucket;
  const cashDest = formatCashContainerLabelAr({
    cashBucket: effectiveBucket ?? (cashD.gt(0) ? "DRAWER" : null),
    shiftId: cashLeg?.shiftId ?? data.shiftId,
    shiftUserName: cashLeg?.shiftUserName ?? data.shiftUserName ?? data.cashierName,
  });
  const cashTargetNoun = effectiveBucket === "TREASURY" ? "للخزينة" : "للدرج";

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: isRecover ? "سند تحصيل دين توصيل معدوم" : "سند تسوية عجز المندوب",
    subtitle: ref ? `رقم السند: ${ref}` : data.partyName,
    meta: [
      ref ? `رقم السند: ${ref}` : "",
      `جهة التوصيل: ${data.partyName}`,
      actionLabel ? `نوع التسوية: ${actionLabel}` : "",
      hasPaidNow && effectiveMethod
        ? `طريقة الدفع: ${formatPaymentMethodLabelAr(effectiveMethod)}`
        : "",
      cashD.gt(0) && cashDest ? `وجهة النقد: ${cashDest}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.shiftId != null ? `الوردية: #${data.shiftId}` : "",
      data.cashierName ? `أمين الصندوق: ${data.cashierName}` : "",
      `التاريخ: ${stamp(data.createdAt)}`,
      data.reason?.trim() ? `البيان: ${data.reason.trim()}` : "",
    ].filter(Boolean),
    totals: [
      ...(hasExplicitTenderSplit
        ? [
            {
              label: `النقد الفعلي الداخل ${cashTargetNoun}`,
              value: moneyText(cashD.toFixed(2)),
            },
            {
              label: cardRefs.length
                ? `المسدّد بالبطاقة (مرجع #${cardRefs.join("، ")})`
                : "المسدّد بالبطاقة",
              value: moneyText(cardD.toFixed(2)),
            },
          ]
        : []),
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      {
        label: isRecover ? "المبلغ المسترد للخزينة" : "مبلغ تسوية العجز",
        value: moneyText(amt),
        emphasize: true,
      },
    ],
    footer: "سند مالي مثبت على دفتر ذمم التوصيل.\nتوقيع المندوب: ________________   توقيع الكاشير: ________________",
    barcodeSet: safeCode128(ref, ref ? `سند تسوية ${ref}` : ""),
  };
}

export function printShortfallSettlementVoucher(
  data: ShortfallSettlementVoucherData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildShortfallSettlementDoc(data), options);
}

export interface DeliveryFeeRefundReceiptData {
  refundNumber?: string | null;
  sourceRef: string;
  customerName?: string | null;
  customerPhone?: string | null;
  amount: string | number;
  paymentMethod?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  reason?: string | null;
  refundedAt?: Date | string | null;
}

export function buildDeliveryFeeRefundDoc(data: DeliveryFeeRefundReceiptData): PrintDoc {
  const amt = D(data.amount ?? 0).toFixed(2);
  const code = data.refundNumber?.trim() || data.sourceRef.trim();
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "إيصال رد أمانة / أجرة توصيل",
    subtitle: data.refundNumber ? `رقم السند: ${data.refundNumber}` : `المصدر: ${data.sourceRef}`,
    meta: [
      data.refundNumber ? `رقم السند: ${data.refundNumber}` : "",
      `المرجع الأصلي: ${data.sourceRef}`,
      data.customerName ? `المستفيد: ${data.customerName}` : "",
      data.customerPhone ? `هاتف المستفيد: ${data.customerPhone}` : "",
      data.paymentMethod ? `طريقة الاسترداد: ${paymentMethodLabel(data.paymentMethod)}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير: ${data.cashierName}` : "",
      `تاريخ الرد: ${stamp(data.refundedAt)}`,
      data.reason?.trim() ? `السبب: ${data.reason.trim()}` : "",
    ].filter(Boolean),
    totals: [
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      { label: "المبلغ المسترد", value: moneyText(amt) },
    ],
    footer: "يثبت هذا الإيصال رد أمانة / أجرة التوصيل للمستفيد.\nتوقيع المستلم: ________________________",
    barcodeSet: safeCode128(code, `رد أجرة توصيل — ${code}`),
  };
}

export function printDeliveryFeeRefundReceipt(
  data: DeliveryFeeRefundReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDeliveryFeeRefundDoc(data), options);
}

export interface DeliveryFeeHeldReceiptData {
  receiptNumber?: string | null;
  documentNumber: string;
  documentKind?: "WORK_ORDER" | "INVOICE";
  customerName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  deliveryGovernorate?: string | null;
  amount: string | number;
  paymentMethod?: string | null;
  paymentReference?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  branchName?: string | null;
  cashierName?: string | null;
  collectedAt?: Date | string | null;
}

export function buildDeliveryFeeHeldReceiptDoc(
  data: DeliveryFeeHeldReceiptData,
): PrintDoc {
  const amtD = Decimal.max(0, D(data.amount ?? 0));
  const amt = amtD.toFixed(2);
  const docRef = data.documentNumber.trim();
  const receiptRef = data.receiptNumber?.trim() || docRef;
  const isWorkOrder =
    data.documentKind === "WORK_ORDER" ||
    docRef.toUpperCase().startsWith("WO-");
  const kindLabel = isWorkOrder ? "أمر شغل" : "فاتورة مبيعات";
  const rawMethod = (data.paymentMethod ?? "CASH").trim().toUpperCase();
  const methodLabel =
    rawMethod === "CASH"
      ? "نقداً"
      : rawMethod === "CARD"
        ? "بطاقة"
        : formatPaymentMethodLabelAr(rawMethod);
  const cashDest =
    rawMethod === "CASH"
      ? formatCashContainerLabelAr({
          cashBucket: data.cashBucket ?? "DRAWER",
          shiftId: data.shiftId,
          shiftUserName: data.cashierName,
        })
      : null;

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "إيصال قبض أجرة توصيل",
    subtitle: `${kindLabel} — ${docRef}`,
    meta: [
      data.receiptNumber?.trim()
        ? `رقم الإيصال: ${data.receiptNumber.trim()}`
        : "",
      `المرجع: ${docRef}`,
      data.customerName?.trim() ? `العميل: ${data.customerName.trim()}` : "",
      data.recipientPhone?.trim()
        ? `هاتف المستلم: ${data.recipientPhone.trim()}`
        : "",
      data.deliveryGovernorate?.trim()
        ? `المحافظة: ${data.deliveryGovernorate.trim()}`
        : "",
      data.deliveryAddress?.trim()
        ? `عنوان التوصيل: ${data.deliveryAddress.trim()}`
        : "",
      `طريقة الدفع: ${methodLabel}`,
      data.paymentReference?.trim()
        ? `مرجع العملية: ${data.paymentReference.trim()}`
        : "",
      cashDest ? `وجهة النقد: ${cashDest}` : "",
      data.shiftId != null ? `الوردية: #${data.shiftId}` : "",
      data.branchName?.trim() ? `الفرع: ${data.branchName.trim()}` : "",
      data.cashierName?.trim() ? `الكاشير: ${data.cashierName.trim()}` : "",
      `وقت القبض: ${stamp(data.collectedAt)}`,
    ].filter(Boolean),
    totals: [
      ...(amtD.gt(0)
        ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) }]
        : []),
      {
        label: "أجرة التوصيل المقبوضة",
        value: moneyText(amt),
        emphasize: true,
      },
    ],
    footer:
      "أجرة توصيل مقبوضة أمانةً للمندوب — شكراً لتعاملكم مع مكتبة العربية.",
    barcodeSet: safeCode128(receiptRef, `أجرة توصيل ${docRef}`),
  };
}

export function printDeliveryFeeHeldReceipt(
  data: DeliveryFeeHeldReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDeliveryFeeHeldReceiptDoc(data), options);
}

export interface OverageRefundReceiptData {
  refundNumber?: string | null;
  sourceRef: string;
  beneficiaryName?: string | null;
  beneficiaryRole?: "CUSTOMER" | "CARRIER" | string | null;
  amount: string | number;
  paymentMethod?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  notes?: string | null;
  refundedAt?: Date | string | null;
}

export function buildOverageRefundDoc(data: OverageRefundReceiptData): PrintDoc {
  const amt = D(data.amount ?? 0).toFixed(2);
  const code = data.refundNumber?.trim() || data.sourceRef.trim();
  const roleLabel =
    data.beneficiaryRole === "CARRIER"
      ? "ناقل / مندوب توصيل"
      : data.beneficiaryRole === "CUSTOMER"
        ? "عميل"
        : data.beneficiaryRole?.trim()
          ? /^[A-Z0-9_]+$/.test(data.beneficiaryRole.trim())
            ? "مستفيد"
            : data.beneficiaryRole
          : "";
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "إيصال رد فائض تحصيل / رسوم",
    subtitle: data.refundNumber ? `رقم السند: ${data.refundNumber}` : `المصدر: ${data.sourceRef}`,
    meta: [
      data.refundNumber ? `رقم السند: ${data.refundNumber}` : "",
      `المرجع: ${data.sourceRef}`,
      data.beneficiaryName ? `المستفيد: ${data.beneficiaryName}` : "",
      roleLabel ? `صفة المستفيد: ${roleLabel}` : "",
      data.paymentMethod ? `طريقة الاسترداد: ${paymentMethodLabel(data.paymentMethod)}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير: ${data.cashierName}` : "",
      `التاريخ: ${stamp(data.refundedAt)}`,
      data.notes?.trim() ? `ملاحظات: ${data.notes.trim()}` : "",
    ].filter(Boolean),
    totals: [
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      { label: "صافي الفائض المردود", value: moneyText(amt) },
    ],
    footer: "إيصال صرف حقوق / فائض تحصيل معتمد.\nتوقيع المستلم: ________________________",
    barcodeSet: safeCode128(code, `رد فائض — ${code}`),
  };
}

export function printOverageRefundReceipt(
  data: OverageRefundReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildOverageRefundDoc(data), options);
}

export interface AssignmentCancelReceiptData {
  action?: "cancelAssignment" | "declareReturn";
  consignmentNumber: string;
  sourceRef?: string | null;
  partyName?: string | null;
  recipientName?: string | null;
  codAmount?: string | number | null;
  reason: string;
  branchName?: string | null;
  cashierName?: string | null;
  occurredAt?: Date | string | null;
}

export function buildAssignmentCancelDoc(data: AssignmentCancelReceiptData): PrintDoc {
  const isDeclare = data.action === "declareReturn";
  const cod = D(data.codAmount ?? 0).toFixed(2);
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: isDeclare ? "محضر إعلان رجوع طرد" : "محضر إلغاء إسناد طرد",
    subtitle: data.consignmentNumber,
    meta: [
      `رقم الطرد: ${data.consignmentNumber}`,
      data.sourceRef ? `المصدر: ${data.sourceRef}` : "",
      data.partyName ? `جهة التوصيل: ${data.partyName}` : "",
      data.recipientName ? `المستلم: ${data.recipientName}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الموظف: ${data.cashierName}` : "",
      `الوقت: ${stamp(data.occurredAt)}`,
      `السبب: ${data.reason.trim()}`,
    ].filter(Boolean),
    totals: [
      {
        label: isDeclare ? "مطالبة الطرد قيد الرجوع" : "مطالبة الإسناد الملغى",
        value: moneyText(cod),
      },
    ],
    footer: isDeclare
      ? "يثبت إعلان رجوع الطرد بانتظار الاستلام والفحص المادي في محطة المرتجع."
      : "يثبت إلغاء إسناد الطرد وعودته لعهدة الفرع؛ لا يلغي الفاتورة ولا يرد نقداً للعميل.",
    barcodeSet: safeCode128(data.consignmentNumber, `الطرد ${data.consignmentNumber}`),
  };
}

export function printAssignmentCancelReceipt(
  data: AssignmentCancelReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildAssignmentCancelDoc(data), options);
}

export interface OrderCancellationReceiptData {
  documentNumber: string;
  orderKind?: "INVOICE" | "WORK_ORDER" | "ONLINE_ORDER" | string;
  customerName?: string | null;
  customerPhone?: string | null;
  originalTotal?: string | number | null;
  isReturn?: boolean;
  returnedGoodsValue?: string | number | null;
  accountSettlementAmount?: string | number | null;
  refundedAmount?: string | number | null;
  pendingRefundAmount?: string | number | null;
  pendingRefundRef?: string | null;
  refundMethod?: string | null;
  refundCashBucket?: "DRAWER" | "TREASURY" | string | null;
  refundShiftId?: number | string | null;
  refundShiftUserName?: string | null;
  reason?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  cancelledAt?: Date | string | null;
}

export function formatRefundCashSourceLabel(params: {
  cashBucket?: string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
}): string | null {
  if (params.cashBucket === "TREASURY") return "خزينة الفرع";
  if (params.shiftId != null && String(params.shiftId).trim() !== "") {
    return `درج وردية #${params.shiftId}${params.shiftUserName ? ` (${params.shiftUserName})` : ""}`;
  }
  if (params.cashBucket === "DRAWER") return "درج الوردية";
  return null;
}

export function buildOrderCancellationDoc(data: OrderCancellationReceiptData): PrintDoc {
  const refunded = D(data.refundedAmount ?? 0).toFixed(2);
  const hasCashRefund = D(refunded).gt(0);
  const pendingRefund = D(data.pendingRefundAmount ?? 0).toFixed(2);
  const hasPendingRefund = D(pendingRefund).gt(0);
  const returnedGoods = data.returnedGoodsValue != null ? D(data.returnedGoodsValue).toFixed(2) : null;
  const accountSettled = data.accountSettlementAmount != null ? D(data.accountSettlementAmount).toFixed(2) : null;
  const hasAccountSettled = accountSettled != null && D(accountSettled).gt(0);
  const orig = data.originalTotal != null ? D(data.originalTotal).toFixed(2) : null;
  const kindLabel =
    data.orderKind === "WORK_ORDER"
      ? "أمر شغل"
      : data.orderKind === "ONLINE_ORDER"
        ? "طلب متجر إلكتروني"
        : "فاتورة مبيعات";
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: data.isReturn
      ? "إيصال مرتجع وتسوية مستحقات"
      : hasPendingRefund && !hasCashRefund
        ? "إشعار إلغاء وطلب استرداد معلّق"
        : "إيصال إلغاء واسترداد مستحقات",
    subtitle: `${kindLabel} — ${data.documentNumber}`,
    meta: [
      `رقم المستند: ${data.documentNumber}`,
      `نوع المستند: ${kindLabel}`,
      data.customerName ? `العميل: ${data.customerName}` : "",
      data.customerPhone ? `هاتف العميل: ${data.customerPhone}` : "",
      hasCashRefund && data.refundMethod
        ? `طريقة الاسترداد: ${paymentMethodLabel(data.refundMethod)}`
        : hasPendingRefund && data.refundMethod
          ? `طريقة الاسترداد المطلوبة: ${paymentMethodLabel(data.refundMethod)}`
          : "",
      hasCashRefund
        ? (() => {
            const src = formatRefundCashSourceLabel({
              cashBucket: data.refundCashBucket,
              shiftId: data.refundShiftId,
              shiftUserName: data.refundShiftUserName,
            });
            return src ? `مصدر الصرف النقدي: ${src}` : "";
          })()
        : "",
      data.pendingRefundRef?.trim() ? `مرجع طلب الصرف المعلّق: ${data.pendingRefundRef.trim()}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير: ${data.cashierName}` : "",
      `وقت الإلغاء: ${stamp(data.cancelledAt)}`,
      data.reason?.trim() ? `سبب الإلغاء: ${data.reason.trim()}` : "",
    ].filter(Boolean),
    totals: [
      ...(orig != null ? [{ label: data.isReturn ? "قيمة الفاتورة الأصلية" : "قيمة المستند الملغى", value: moneyText(orig) }] : []),
      ...(returnedGoods != null ? [{ label: "قيمة البضاعة المرتجعة", value: moneyText(returnedGoods) }] : []),
      ...(hasAccountSettled ? [{ label: "تسوية ذمة / رصيد العميل", value: moneyText(accountSettled!) }] : []),
      ...(hasCashRefund ? [{ label: "تفقيط المسترد", value: formatArabicMoneyWords(refunded) }] : []),
      { label: "المبلغ المسترد للعميل", value: moneyText(refunded) },
      ...(hasPendingRefund
        ? [{ label: "مبلغ استرداد معلّق (بانتظار الاعتماد)", value: moneyText(pendingRefund) }]
        : []),
    ],
    footer: hasCashRefund
      ? "تمت العملية أصولياً وتسليم المبلغ المسترد أعلاه للمستلم.\nتوقيع المستلم: ________________________"
      : hasPendingRefund
        ? "تمت العملية وأُنشئ طلب استرداد معلّق بانتظار الاعتماد — لم يُصرف مبلغ بموجب هذا الإشعار."
        : "تمت العملية أصولياً وتسوية أثرها المالي والمخزني بلا صرف نقدي.",
    barcodeSet: safeCode128(data.documentNumber, `إلغاء ${data.documentNumber}`),
  };
}

export function printOrderCancellationReceipt(
  data: OrderCancellationReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildOrderCancellationDoc(data), options);
}

export function buildExecutedReturnReceiptPayload(params: {
  documentNumber: string;
  customerName?: string | null;
  customerPhone?: string | null;
  originalTotal?: string | number | null;
  returnedTotal?: string | number | null;
  requestedRefundAmount?: string | number | null;
  refundMethod?: string | null;
  refundCashBucket?: "DRAWER" | "TREASURY" | string | null;
  refundShiftId?: number | string | null;
  refundShiftUserName?: string | null;
  pendingRefundAmount?: string | number | null;
  pendingRefundVoucherNumber?: string | null;
  reason?: string | null;
  cashierName?: string | null;
}): OrderCancellationReceiptData {
  const goodsVal = D(params.returnedTotal ?? 0);
  const requested = D(params.requestedRefundAmount ?? 0);
  const pending = D(params.pendingRefundAmount ?? 0);
  const rawCompleted = requested.minus(pending);
  const completed = rawCompleted.gt(0) ? rawCompleted : D(0);
  const rawAccountSettled = goodsVal.minus(completed).minus(pending.gt(0) ? pending : D(0));
  const accountSettled = rawAccountSettled.gt(0) ? rawAccountSettled : D(0);
  return {
    isReturn: true,
    documentNumber: params.documentNumber,
    orderKind: "INVOICE",
    customerName: params.customerName ?? null,
    customerPhone: params.customerPhone ?? null,
    originalTotal: params.originalTotal ?? null,
    returnedGoodsValue: goodsVal.toFixed(2),
    accountSettlementAmount: accountSettled.gt(0) ? accountSettled.toFixed(2) : null,
    refundedAmount: completed.toFixed(2),
    pendingRefundAmount: pending.gt(0) ? pending.toFixed(2) : null,
    pendingRefundRef: params.pendingRefundVoucherNumber ?? null,
    refundMethod: params.refundMethod ?? null,
    refundCashBucket: params.refundCashBucket ?? null,
    refundShiftId: params.refundShiftId ?? null,
    refundShiftUserName: params.refundShiftUserName ?? null,
    reason: params.reason ?? null,
    cashierName: params.cashierName ?? null,
  };
}

export interface InvoicePaymentReceiptData {
  receiptNumber?: string | null;
  invoiceNumber: string;
  customerName?: string | null;
  customerPhone?: string | null;
  invoiceTotal?: string | number | null;
  paidBefore?: string | number | null;
  amountPaid: string | number;
  remainingAfter?: string | number | null;
  paymentMethod?: string | null;
  reference?: string | null;
  payments?: readonly TenderBreakdownLeg[];
  heldDeliveryFee?: string | number | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  paidAt?: Date | string | null;
}

function buildTenderLegPrintRows(params: {
  legs: readonly TenderBreakdownLeg[];
  fallbackCashBucket?: string | null;
  fallbackShiftId?: number | string | null;
  fallbackShiftUserName?: string | null;
}): string[][] {
  const rows: string[][] = [];
  for (const leg of params.legs) {
    const legAmt = D(leg.amount ?? 0);
    if (legAmt.lte(0)) continue;
    const methodUpper = (leg.method ?? "").trim().toUpperCase();
    if (methodUpper === "CASH") {
      const dest = formatCashContainerLabelAr({
        cashBucket: leg.cashBucket ?? params.fallbackCashBucket ?? "DRAWER",
        shiftId: leg.shiftId ?? params.fallbackShiftId,
        shiftUserName: leg.shiftUserName ?? params.fallbackShiftUserName,
      });
      rows.push([`نقدي${dest ? ` — ${dest}` : ""}`, moneyText(legAmt.toFixed(2))]);
    } else if (methodUpper === "CARD") {
      const cleanRef = leg.reference?.trim();
      rows.push([
        `بطاقة${cleanRef ? ` — مرجع #${cleanRef}` : ""}`,
        moneyText(legAmt.toFixed(2)),
      ]);
    } else {
      const cleanRef = leg.reference?.trim();
      rows.push([
        `${formatPaymentMethodLabelAr(leg.method)}${cleanRef ? ` — مرجع #${cleanRef}` : ""}`,
        moneyText(legAmt.toFixed(2)),
      ]);
    }
  }
  return rows;
}

export function buildInvoicePaymentDoc(data: InvoicePaymentReceiptData): PrintDoc {
  const rawPaidD = Decimal.max(0, D(data.amountPaid ?? 0));
  const heldFeeD = Decimal.max(0, D(data.heldDeliveryFee ?? 0));
  const activeLegs = (data.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;

  let invoiceAppliedD = rawPaidD;
  let totalCollectedD = rawPaidD;
  if (heldFeeD.gt(0)) {
    if (legSummary && D(legSummary.grandTotal).gt(0) && rawPaidD.eq(D(legSummary.grandTotal))) {
      totalCollectedD = rawPaidD;
      invoiceAppliedD = Decimal.max(0, totalCollectedD.minus(heldFeeD));
    } else if (data.invoiceTotal != null && data.remainingAfter != null) {
      const expectedInvoiceDelta = Decimal.max(
        0,
        D(data.invoiceTotal)
          .minus(D(data.paidBefore ?? 0))
          .minus(D(data.remainingAfter)),
      );
      if (expectedInvoiceDelta.gt(0) && rawPaidD.eq(expectedInvoiceDelta.plus(heldFeeD))) {
        invoiceAppliedD = expectedInvoiceDelta;
        totalCollectedD = rawPaidD;
      } else {
        invoiceAppliedD = rawPaidD;
        totalCollectedD = rawPaidD.plus(heldFeeD);
      }
    } else {
      invoiceAppliedD = rawPaidD;
      totalCollectedD = rawPaidD.plus(heldFeeD);
    }
  }

  const paid = totalCollectedD.toFixed(2);
  const hasPaidNow = totalCollectedD.gt(0);
  const hasRemaining = data.remainingAfter != null && D(data.remainingAfter).gt(0);
  const code = data.receiptNumber?.trim() || data.invoiceNumber.trim();

  const effectiveMethod = legSummary
    ? legSummary.effectiveMethod
    : data.paymentMethod ?? null;
  const hasCash = legSummary
    ? D(legSummary.cashTotal).gt(0)
    : hasPaidNow &&
      (!effectiveMethod || effectiveMethod.trim().toUpperCase() === "CASH");
  const cashLeg = activeLegs.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH",
  );
  const cashDest = hasCash
    ? formatCashContainerLabelAr({
        cashBucket: cashLeg?.cashBucket ?? data.cashBucket ?? "DRAWER",
        shiftId: cashLeg?.shiftId ?? data.shiftId,
        shiftUserName:
          cashLeg?.shiftUserName ?? data.shiftUserName ?? data.cashierName,
      })
    : null;
  const splitRows =
    activeLegs.length > 1
      ? buildTenderLegPrintRows({
          legs: activeLegs,
          fallbackCashBucket: data.cashBucket,
          fallbackShiftId: data.shiftId,
          fallbackShiftUserName: data.shiftUserName ?? data.cashierName,
        })
      : [];

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: hasPaidNow
      ? "إيصال قبض دفعة فاتورة"
      : hasRemaining
        ? "إيصال تسليم طلب (آجل)"
        : "إيصال تسليم طلب مسدّد مسبقاً",
    subtitle: `فاتورة ${data.invoiceNumber}`,
    meta: [
      data.receiptNumber ? `رقم إيصال القبض: ${data.receiptNumber}` : "",
      `رقم الفاتورة: ${data.invoiceNumber}`,
      data.customerName ? `العميل: ${data.customerName}` : "",
      data.customerPhone ? `هاتف العميل: ${data.customerPhone}` : "",
      hasPaidNow && effectiveMethod
        ? `طريقة الدفع: ${formatPaymentMethodLabelAr(effectiveMethod)}`
        : "",
      hasCash && cashDest ? `وجهة النقد: ${cashDest}` : "",
      data.reference?.trim()
        ? `مرجع الحركة: ${data.reference.trim()}`
        : legSummary && legSummary.cardReferences.length > 0 && activeLegs.length === 1
          ? `مرجع البطاقة: #${legSummary.cardReferences.join("، ")}`
          : "",
      data.shiftId != null ? `الوردية: #${data.shiftId}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير: ${data.cashierName}` : "",
      `${hasPaidNow ? "وقت القبض" : "وقت التسليم"}: ${stamp(data.paidAt)}`,
    ].filter(Boolean),
    ...(splitRows.length > 1
      ? {
          columns: ["تفصيل وسيلة القبض", "المبلغ"],
          rows: splitRows,
        }
      : {}),
    totals: [
      ...(data.invoiceTotal != null
        ? [{ label: "إجمالي الفاتورة", value: moneyText(data.invoiceTotal) }]
        : []),
      ...(data.paidBefore != null
        ? [{ label: "المدفوع سابقاً", value: moneyText(data.paidBefore) }]
        : []),
      ...(heldFeeD.gt(0)
        ? [
            { label: "تسديد الفاتورة", value: moneyText(invoiceAppliedD.toFixed(2)) },
            { label: "أمانة أجرة توصيل للمندوب", value: moneyText(heldFeeD.toFixed(2)) },
          ]
        : []),
      ...(data.remainingAfter != null
        ? [{ label: "المتبقي بعد الدفعة", value: moneyText(data.remainingAfter) }]
        : []),
      ...(hasPaidNow ? [{ label: "تفقيط الدفعة", value: formatArabicMoneyWords(paid) }] : []),
      {
        label: heldFeeD.gt(0) ? "إجمالي المقبوض الآن" : "المبلغ المقبوض الآن",
        value: moneyText(paid),
        emphasize: true,
      },
    ],
    footer: "شكراً لتعاملكم مع مكتبة العربية.",
    barcodeSet: safeCode128(code, `قبض فاتورة ${data.invoiceNumber}`),
  };
}

export function printInvoicePaymentReceipt(
  data: InvoicePaymentReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildInvoicePaymentDoc(data), options);
}

export interface InstallmentPaymentReceiptData {
  receiptNumber?: string | null;
  planNumber?: string | null;
  invoiceNumber?: string | null;
  installmentSequence: number | string;
  totalInstallments?: number | string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  amountPaid: string | number;
  paymentMethod?: string | null;
  reference?: string | null;
  payments?: readonly TenderBreakdownLeg[];
  remainingInstallmentsCount?: number | null;
  remainingPlanBalance?: string | number | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  paidAt?: Date | string | null;
}

export function buildInstallmentPaymentDoc(
  data: InstallmentPaymentReceiptData,
): PrintDoc {
  const paidD = Decimal.max(0, D(data.amountPaid ?? 0));
  const paid = paidD.toFixed(2);
  const activeLegs = (data.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;
  const effectiveMethod = legSummary
    ? legSummary.effectiveMethod
    : data.paymentMethod ?? "CASH";
  const hasCash = legSummary
    ? D(legSummary.cashTotal).gt(0)
    : effectiveMethod.trim().toUpperCase() === "CASH";
  const cashLeg = activeLegs.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH",
  );
  const cashDest = hasCash
    ? formatCashContainerLabelAr({
        cashBucket: cashLeg?.cashBucket ?? data.cashBucket ?? "DRAWER",
        shiftId: cashLeg?.shiftId ?? data.shiftId,
        shiftUserName:
          cashLeg?.shiftUserName ?? data.shiftUserName ?? data.cashierName,
      })
    : null;
  const splitRows =
    activeLegs.length > 0
      ? buildTenderLegPrintRows({
          legs: activeLegs,
          fallbackCashBucket: data.cashBucket,
          fallbackShiftId: data.shiftId,
          fallbackShiftUserName: data.shiftUserName ?? data.cashierName,
        })
      : [];
  const seqLabel = data.totalInstallments
    ? `القسط #${data.installmentSequence} من ${data.totalInstallments}`
    : `القسط #${data.installmentSequence}`;
  const planOrInvRef =
    data.planNumber?.trim() ||
    data.invoiceNumber?.trim() ||
    `INST-${data.installmentSequence}`;
  const code = data.receiptNumber?.trim() || planOrInvRef;

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "إيصال سداد قسط",
    subtitle: `${seqLabel}${data.invoiceNumber ? ` — فاتورة ${data.invoiceNumber}` : data.planNumber ? ` — خطة ${data.planNumber}` : ""}`,
    meta: [
      data.receiptNumber ? `رقم الإيصال: ${data.receiptNumber}` : "",
      data.planNumber ? `مرجع خطة الأقساط: ${data.planNumber}` : "",
      data.invoiceNumber ? `الفاتورة المرتبطة: ${data.invoiceNumber}` : "",
      `رقم القسط المسدد: ${seqLabel}`,
      data.customerName ? `العميل: ${data.customerName}` : "",
      data.customerPhone ? `هاتف العميل: ${data.customerPhone}` : "",
      `طريقة الدفع: ${formatPaymentMethodLabelAr(effectiveMethod)}`,
      hasCash && cashDest ? `وجهة النقد: ${cashDest}` : "",
      data.reference?.trim()
        ? `مرجع الحركة: ${data.reference.trim()}`
        : legSummary && legSummary.cardReferences.length > 0 && activeLegs.length === 1
          ? `مرجع البطاقة: #${legSummary.cardReferences.join("، ")}`
          : "",
      data.shiftId != null ? `الوردية: #${data.shiftId}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الموظف المستلم: ${data.cashierName}` : "",
      `وقت السداد: ${stamp(data.paidAt)}`,
    ].filter(Boolean),
    ...(splitRows.length > 0
      ? {
          columns: ["تفصيل وسيلة السداد", "المبلغ"],
          rows: splitRows,
        }
      : {}),
    totals: [
      ...(data.remainingInstallmentsCount != null
        ? [
            {
              label: "عدد الأقساط المتبقية",
              value: `${data.remainingInstallmentsCount} قسط`,
            },
          ]
        : []),
      ...(data.remainingPlanBalance != null
        ? [
            {
              label: "الرصيد المتبقي للخطة",
              value: moneyText(data.remainingPlanBalance),
            },
          ]
        : []),
      ...(paidD.gt(0)
        ? [{ label: "تفقيط القسط", value: formatArabicMoneyWords(paid) }]
        : []),
      {
        label: "مبلغ القسط المقبوض الآن",
        value: moneyText(paid),
        emphasize: true,
      },
    ],
    footer: "شكراً لالتزامكم بجدول السداد — مكتبة العربية.",
    barcodeSet: safeCode128(code, `سداد قسط ${seqLabel}`),
  };
}

export interface CashDropReceiptData {
  dropNumber?: string | null;
  shiftId: number | string;
  amount: string | number;
  destinationLabel?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  reason?: string | null;
  createdAt?: Date | string | null;
}

export function buildCashDropDoc(data: CashDropReceiptData): PrintDoc {
  const amt = D(data.amount ?? 0).toFixed(2);
  const code = data.dropNumber?.trim() || `SHF-${data.shiftId}`;
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "قسيمة سحب نقدي من الدرج",
    subtitle: data.dropNumber ? `رقم القسيمة: ${data.dropNumber}` : `وردية #${data.shiftId}`,
    meta: [
      data.dropNumber ? `رقم القسيمة: ${data.dropNumber}` : "",
      `رقم الوردية: ${data.shiftId}`,
      data.destinationLabel ? `الوجهة: ${data.destinationLabel}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير المسلم: ${data.cashierName}` : "",
      `وقت السحب: ${stamp(data.createdAt)}`,
      data.reason?.trim() ? `البيان: ${data.reason.trim()}` : "",
    ].filter(Boolean),
    totals: [
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      { label: "المبلغ المسحوب من الدرج", value: moneyText(amt) },
    ],
    footer: "توضع نسخة مع النقد المسحوب للخزينة.\nتوقيع الكاشير: ____________   توقيع المستلم: ____________",
    barcodeSet: safeCode128(code, `سحب نقدي — ${code}`),
  };
}

export function printCashDropReceipt(
  data: CashDropReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildCashDropDoc(data), options);
}

export interface DrawerExpenseReceiptData {
  expenseNumber: string;
  categoryName?: string | null;
  payeeName?: string | null;
  amount: string | number;
  paymentMethod?: string | null;
  shiftId?: number | string | null;
  branchName?: string | null;
  cashierName?: string | null;
  description?: string | null;
  createdAt?: Date | string | null;
}

export function buildDrawerExpenseDoc(data: DrawerExpenseReceiptData): PrintDoc {
  const amt = D(data.amount ?? 0).toFixed(2);
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "سند صرف مصروف من الدرج",
    subtitle: `سند رقم ${data.expenseNumber}`,
    meta: [
      `رقم السند: ${data.expenseNumber}`,
      data.categoryName ? `بند المصروف: ${data.categoryName}` : "",
      data.payeeName ? `المستفيد: ${data.payeeName}` : "",
      data.paymentMethod ? `طريقة الصرف: ${paymentMethodLabel(data.paymentMethod)}` : "",
      data.shiftId != null ? `الوردية: ${data.shiftId}` : "",
      data.branchName ? `الفرع: ${data.branchName}` : "",
      data.cashierName ? `الكاشير: ${data.cashierName}` : "",
      `التاريخ: ${stamp(data.createdAt)}`,
      data.description?.trim() ? `البيان: ${data.description.trim()}` : "",
    ].filter(Boolean),
    totals: [
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt) },
      { label: "مبلغ المصروف", value: moneyText(amt) },
    ],
    footer: "سند صرف معتمد من عهدة الدرج.\nتوقيع المستلم: ________________   توقيع الكاشير: ________________",
    barcodeSet: safeCode128(data.expenseNumber, `مصروف ${data.expenseNumber}`),
  };
}

export function printDrawerExpenseReceipt(
  data: DrawerExpenseReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDrawerExpenseDoc(data), options);
}

export interface AftercarePrepareLabelInput {
  executionId: number | string;
  caseNumber?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  governorate?: string | null;
  addressText?: string | null;
  notes?: string | null;
  items?: ShippingLabelItem[];
  createdAt?: Date | string | null;
  isReprint?: boolean;
}

export function printAftercarePrepareLabel(
  input: AftercarePrepareLabelInput,
  options?: PrintWindowOptions,
) {
  const ref = `AE-${input.executionId}`;
  const items: ShippingLabelItem[] =
    input.items && input.items.length > 0
      ? input.items
      : [
          {
            productName: input.caseNumber
              ? `دفعة معالجة / تعويض (${input.caseNumber})`
              : `دفعة معالجة / تعويض (${ref})`,
            unitName: "",
            quantity: "1",
          },
        ];
  return printShippingLabel(
    {
      orderNumber: ref,
      barcodeValue: ref,
      customerName: input.customerName ?? null,
      customerPhone: input.customerPhone ?? null,
      governorate: input.governorate ?? null,
      addressText: input.addressText ?? null,
      total: "0.00",
      paymentState: "PREPAID",
      notes:
        input.notes?.trim() ||
        "ملصق تجهيز معالجة / تعويض — لا يحصل أي مبلغ من العميل",
      createdAt: input.createdAt ?? new Date(),
      printedAt: new Date(),
      isReprint: input.isReprint,
      items,
    },
    options,
  );
}


export interface PosDeliveryLabelReceiptLike {
  invoiceNumber: string;
  invoiceId: number;
  customerName?: string | null;
  customerPhone?: string | null;
  total: number;
  received: number;
  returnedTotal?: string | number | null;
  status?: string | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  deliveryFree?: boolean | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
  lines: Array<{ name: string; unit: string; qty: number }>;
  delivery?: {
    partyName: string;
    fee: string;
    feeCollection: "COURIER" | "COUNTER" | "SHOP";
    address?: string | null;
    governorate?: string | null;
    recipientName?: string | null;
    recipientPhone?: string | null;
    externalTrackingRef?: string | null;
  } | null;
  consignmentNumber?: string | null;
  qrPayload?: string | null;
  promoSummary?: import("./promoPrintSummary").PromoPrintSummary | null;
}

export function buildPosDeliveryShippingLabelData(
  rec: PosDeliveryLabelReceiptLike,
  isReprint = false,
): ShippingLabelData {
  const normalizedExtra = normalizePrintedExtraCharges(rec.extraCharges);
  const facts = invoicePrintAmounts({
    total: rec.total,
    paidAmount: rec.received,
    returnedTotal: rec.returnedTotal,
    status: rec.status,
    paymentMode: rec.paymentMode,
    collectCreditOnDelivery: rec.collectCreditOnDelivery,
    extraCharges: normalizedExtra,
  });
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: rec.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: rec.received,
    goodsRemaining: facts.remainingAmount,
    courierGoodsDue: facts.courierGoodsDue,
    paymentMode: rec.paymentMode,
    collectCreditOnDelivery: rec.collectCreditOnDelivery,
    isDead: facts.dead,
    extraCharges: normalizedExtra,
  });
  const isFreeShipping = Boolean(
    !facts.dead &&
      (rec.promoSummary?.freeShipping ||
        rec.deliveryFree ||
        rec.delivery?.feeCollection === "SHOP"),
  );
  const effectiveFeeCollection =
    isFreeShipping && rec.delivery?.feeCollection === "COURIER"
      ? "SHOP"
      : rec.delivery?.feeCollection;
  const collection = invoiceDeliveryCollection({
    remainingAmount: extra.combinedRemaining,
    paymentMode: rec.paymentMode,
    collectCreditOnDelivery: rec.collectCreditOnDelivery,
    status: rec.status,
    fee: rec.delivery?.fee,
    feeCollection: effectiveFeeCollection,
  });
  const codTotal = D(collection.atDoorDue);
  const creditDueD = D(collection.creditDue);
  const courierFee = D(collection.feeDue);
  const orderNum = rec.consignmentNumber || rec.invoiceNumber;
  const origin = publicVerificationOrigin(
    typeof window !== "undefined" ? window.location.origin : "",
  );
  const signedPayload = rec.qrPayload?.trim();
  const waivedShipping = rec.promoSummary?.waivedDeliveryAmount ?? null;
  const combinedTotalD = D(extra.combinedTotal);
  const combinedPaidD = D(extra.combinedPaid ?? rec.received);
  return {
    orderNumber: orderNum,
    barcodeValue: orderNum,
    customerName: rec.delivery?.recipientName || rec.customerName || null,
    customerPhone: rec.delivery?.recipientPhone || rec.customerPhone || null,
    governorate: rec.delivery?.governorate ?? null,
    addressText: rec.delivery?.address ?? null,
    total: codTotal.toFixed(2),
    subtotal: combinedTotalD.toFixed(2),
    paidAmount: combinedPaidD.gt(0) ? combinedPaidD.toFixed(2) : null,
    shippingFee: courierFee.gt(0) ? courierFee.toFixed(2) : null,
    freeShippingPromo: isFreeShipping,
    waivedShippingAmount: waivedShipping,
    promoTitle: rec.promoSummary?.offerNames?.[0] ?? null,
    paymentState: facts.dead
      ? "CLOSED"
      : codTotal.gt(0)
        ? "COD"
        : creditDueD.gt(0)
          ? "CREDIT"
          : resolveShippingLabelPaymentState(codTotal.toNumber()),
    ...(creditDueD.gt(0) ? { creditAmount: collection.creditDue } : {}),
    deliveryPartyName: rec.delivery?.partyName ?? null,
    externalTrackingRef: rec.delivery?.externalTrackingRef ?? null,
    qrUrl: signedPayload
      ? (origin ? `${origin}/verify?payload=${encodeURIComponent(signedPayload)}` : signedPayload)
      : (orderNum && origin ? `${origin}/verify?ref=${encodeURIComponent(orderNum)}` : null),
    isReprint,
    items: rec.lines.map((l) => ({
      productName: l.name,
      unitName: l.unit,
      quantity: String(l.qty),
    })),
  };
}

export async function printPosDeliveryShippingLabel(
  rec: PosDeliveryLabelReceiptLike,
  printAuthorizedDocument: (
    invoiceId: number,
    purpose: "SHIPPING_LABEL",
    reprint: boolean,
    render: () => Promise<PrintResult>,
  ) => Promise<{ ok: boolean; via: string }>,
  intoWin?: Window | null,
  reprint = false,
): Promise<void> {
  if (!rec.delivery && !rec.consignmentNumber) {
    try { intoWin?.close(); } catch { /* noop */ }
    return;
  }
  const win = intoWin ?? preopenShippingLabelWindow();
  let enteredRender = false;
  try {
    const authRes = await printAuthorizedDocument(rec.invoiceId ?? 0, "SHIPPING_LABEL", reprint, async () => {
      enteredRender = true;
      const res = await printShippingLabel(buildPosDeliveryShippingLabelData(rec, reprint), { into: win });
      return res.ok
        ? { ok: true as const, via: "browser" as const }
        : { ok: false as const, via: "browser" as const, reason: "popup-blocked" as const };
    });
    if (!enteredRender && !authRes.ok) {
      try { win?.close(); } catch { /* noop */ }
    }
  } catch (err) {
    if (!enteredRender) {
      try { win?.close(); } catch { /* noop */ }
    }
    throw err;
  }
}
