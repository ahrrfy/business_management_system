import Decimal from "decimal.js";
import React from "react";
import { type WorkOrderStatus, WO_NEXT_STATUS, WO_STAGE_INDEX, workOrderStatusHue, workOrderStatusLabel, workOrderTimelineLabel } from "@shared/workOrderStatus";
import { isKanbanStateApplicable, isWorkOrderKanbanState, nextKanbanStateInCycle, workOrderKanbanDotCls, workOrderKanbanStateLabel, type WorkOrderKanbanState } from "@shared/workOrderKanban";
import { CheckCircle2, ChevronRight } from "lucide-react";
import type { RouterOutputs } from "@/lib/trpc";
import { fmtAr, fmtInt, formatQuantity, D, positiveDiff, round2 } from "@/lib/money";
import { fmtDate, fmtDateTime, toDate } from "@/lib/date";
import { printWorkOrder } from "@/lib/printing/printTemplates";
import { printWorkOrderReceipt } from "@/lib/printing/print";
import { printShippingLabel, resolveShippingLabelPaymentState, type ShippingLabelData } from "@/lib/printing/shippingLabel";
import { publicVerificationOrigin } from "@/lib/siteHosts";
import { notify } from "@/lib/notify";
import { buildWorkOrderStatusMessage } from "@/lib/whatsapp";
import { deriveWoDeliveryState, woDeliveryStateLabel } from "@shared/workOrderDeliveryState";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";

export type WO = RouterOutputs["workOrders"]["list"][number];
export type Detail = NonNullable<RouterOutputs["workOrders"]["get"]>;
export type Status = "RECEIVED" | "IN_PROGRESS" | "READY" | "DELIVERED";
export type DeliverTarget = { id: number; orderNumber: string; title: string; salePrice: string; deposit: string };

export function workOrderCardLabel(
  o: Pick<WO, "status" | "consignmentId" | "courierDeliveredAt" | "consignmentStatus" | "parcelStatus">,
): string {
  if (o.status === "DELIVERED" && o.consignmentId) {
    return o.courierDeliveredAt ? "وصل للعميل" : "مُرسل للتوصيل";
  }
  const st = deriveWoDeliveryState(o.consignmentStatus, o.parcelStatus);
  if (o.status === "READY" && st !== "NONE") return woDeliveryStateLabel(st)!;
  return workOrderStatusLabel(o.status);
}

// ── المراحل (أعمدة الكانبان) — مطابقة لحالات النظام الحقيقية ──
export const STATUSES: { key: Status; label: string; hint: string; hue: number }[] = [
  { key: "RECEIVED", label: "مُستلَم", hint: "بانتظار البدء", hue: 72 },
  { key: "IN_PROGRESS", label: "قيد التنفيذ", hint: "تحت الإنتاج الآن", hue: 250 },
  { key: "READY", label: "جاهز للتسليم", hint: "جاهز — بانتظار العميل", hue: 293 },
  { key: "DELIVERED", label: "مُغلق/مُرسل", hint: "فاتورة أو إرسالية توصيل", hue: 155 },
];

export const ADV_LABEL: Record<string, React.ReactNode> = {
  IN_PROGRESS: (<><ChevronRight aria-hidden className="size-4 inline-block align-text-bottom me-1" /> بدء التنفيذ (خصم المواد)</>),
  READY: (<><CheckCircle2 aria-hidden className="size-4 inline-block align-text-bottom me-1" /> وضع علامة: جاهز</>),

};

export type ColKey = "INBOX" | "CLAIMED" | "IN_PROGRESS" | "READY";
export const COLUMNS: { key: ColKey; label: string; hint: string; hue: number; status: Status; match: (o: WO) => boolean }[] = [
  { key: "INBOX", label: "طابور وارد", hint: "غير مسحوب — بانتظار فنّي", hue: 72, status: "RECEIVED", match: (o) => o.status === "RECEIVED" && !o.assignedTo },
  { key: "CLAIMED", label: "مسحوب", hint: "مُسنَد لفنّي — لم يبدأ", hue: 235, status: "RECEIVED", match: (o) => o.status === "RECEIVED" && !!o.assignedTo },
  { key: "IN_PROGRESS", label: "قيد التنفيذ", hint: "تحت الإنتاج الآن", hue: 250, status: "IN_PROGRESS", match: (o) => o.status === "IN_PROGRESS" },
  { key: "READY", label: "جاهز للتسليم", hint: "جاهز — بانتظار العميل", hue: 293, status: "READY", match: (o) => o.status === "READY" && deriveWoDeliveryState(o.consignmentStatus, o.parcelStatus) === "NONE" },
];

export const PRIORITIES: Record<string, { label: string; cls: string; rank: number }> = {
  URGENT: { label: "عاجل", cls: "wob-urgent", rank: 3 },
  NORMAL: { label: "عادي", cls: "wob-normal", rank: 2 },
  LOW: { label: "منخفض", cls: "wob-low", rank: 1 },
};


export function colVars(hue: number): React.CSSProperties {
  return {
    ["--c-solid" as string]: `oklch(0.6 0.17 ${hue})`,
    ["--c-soft" as string]: `oklch(0.6 0.17 ${hue} / 0.13)`,
    ["--c-text" as string]: `oklch(0.45 0.17 ${hue})`,
  } as React.CSSProperties;
}

export function avatarHue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function initials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "؟") + (parts[1]?.[0] ?? "")).slice(0, 2);
}

export function dueDayDelta(dueVal: unknown): number | null {
  const due = toDate(dueVal as string | number | Date | null | undefined);
  if (!due) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate());
  return Math.round((dueDay.getTime() - today.getTime()) / 864e5);
}

export function dueInfo(o: { status: string; dueDate: unknown }): { state: "done" | "ok" | "soon" | "late"; text: string } {
  if (o.status === "DELIVERED") return { state: "done", text: "سُلّم" };
  const days = dueDayDelta(o.dueDate);
  if (days == null) return { state: "ok", text: "بلا موعد" };
  if (days < 0) return { state: "late", text: days === -1 ? "متأخر يوم" : `متأخر ${Math.abs(days)} يوم` };
  if (days === 0) return { state: "soon", text: "يستحق اليوم" };
  if (days === 1) return { state: "soon", text: "غداً" };
  return { state: "ok", text: `باقٍ ${days} يوم` };
}

export function progressOf(status: string) {
  const i = Math.max(WO_STAGE_INDEX[status as WorkOrderStatus] ?? 0, 0);
  return { idx: i, pct: Math.round((i / 3) * 100) };
}

export function effectiveWoTotal(o: {
  salePrice?: string | number | null;
  effectiveSalePrice?: string | null;
  invoiceId?: number | null;
  invoiceStatus?: string | null;
  invoiceTotal?: string | null;
  invoiceReturnedTotal?: string | null;
}): string {
  if (o.effectiveSalePrice != null && String(o.effectiveSalePrice).trim() !== "") {
    return String(o.effectiveSalePrice);
  }
  const hasLiveInv =
    o.invoiceId != null &&
    !isDeadInvoiceStatus(o.invoiceStatus) &&
    o.invoiceTotal != null;
  if (hasLiveInv) {
    const net = D(o.invoiceTotal).minus(D(o.invoiceReturnedTotal ?? 0));
    return (net.gt(0) ? net : D(0)).toFixed(2);
  }
  return String(o.salePrice ?? "0");
}

export function effectiveWoDeposit(o: {
  deposit?: string | number | null;
  effectiveDeposit?: string | null;
  invoiceId?: number | null;
  invoiceStatus?: string | null;
  invoicePaidAmount?: string | null;
}): string | null {
  if (o.effectiveDeposit !== undefined) {
    return o.effectiveDeposit == null ? null : String(o.effectiveDeposit);
  }
  const hasLiveInv =
    o.invoiceId != null &&
    !isDeadInvoiceStatus(o.invoiceStatus) &&
    o.invoicePaidAmount !== null &&
    o.invoicePaidAmount !== undefined;
  const val = hasLiveInv ? o.invoicePaidAmount : o.deposit;
  return val == null ? null : String(val);
}

export function computeWorkOrderRemainingDue(
  o: {
    status?: string | null;
    salePrice?: string | number | null;
    deposit?: string | number | null;
    effectiveSalePrice?: string | null;
    effectiveDeposit?: string | null;
    invoiceId?: number | null;
    invoiceStatus?: string | null;
    invoiceTotal?: string | number | null;
    invoiceReturnedTotal?: string | number | null;
    invoicePaidAmount?: string | number | null;
    paymentMode?: string | null;
    paymentState?: string | null;
    hasDelivery?: boolean | null;
    deliveryCost?: string | number | null;
    deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | string | null;
    deliveryFree?: boolean | null;
    parcelStatus?: string | null;
  },
  opts?: { includeCourierFee?: boolean },
) {
  if (o.status === "CANCELLED" || o.paymentState === "PREPAID") return D(0);
  const hasLiveInv =
    o.invoiceId != null &&
    !isDeadInvoiceStatus(o.invoiceStatus) &&
    (o.invoiceTotal != null || o.invoicePaidAmount != null);
  const goodsTotal =
    o.effectiveSalePrice != null && String(o.effectiveSalePrice).trim() !== ""
      ? D(o.effectiveSalePrice)
      : hasLiveInv
        ? (() => {
            const net = D(o.invoiceTotal ?? o.salePrice ?? 0).minus(
              D(o.invoiceReturnedTotal ?? 0),
            );
            return net.gt(0) ? net : D(0);
          })()
        : D(o.salePrice ?? 0);
  const goodsPaid =
    o.effectiveDeposit !== undefined
      ? D(o.effectiveDeposit ?? 0)
      : hasLiveInv
        ? D(o.invoicePaidAmount ?? 0)
        : o.paymentMode === "PREPAID" && o.status === "DELIVERED"
          ? goodsTotal
          : D(o.deposit ?? 0);
  const goodsDue = positiveDiff(goodsTotal.toString(), goodsPaid.toString());
  const feeCollection = o.deliveryFree ? "SHOP" : (o.deliveryFeeCollection ?? "COURIER");
  const unpaidCourierFee =
    opts?.includeCourierFee &&
    o.hasDelivery &&
    !o.deliveryFree &&
    feeCollection === "COURIER" &&
    o.parcelStatus !== "DELIVERED"
      ? D(o.deliveryCost ?? 0)
      : D(0);
  return goodsDue.plus(unpaidCourierFee.gt(0) ? unpaidCourierFee : D(0));
}

export function workOrderContactMessage(o: {
  orderNumber: string;
  title: string;
  status: string;
  customerName: string | null;
  quantity?: number | null;
  dueDate: unknown;
  salePrice?: string | number | null;
  deposit?: string | number | null;
  effectiveSalePrice?: string | null;
  effectiveDeposit?: string | null;
  hasDelivery?: boolean | null;
  deliveryCost?: string | number | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
}) {
  const total = effectiveWoTotal(o);
  const paid = effectiveWoDeposit(o);
  return buildWorkOrderStatusMessage({
    orderNumber: o.orderNumber,
    title: o.title,
    status: o.status,
    customerName: o.customerName,
    quantity: o.quantity,
    dueDate: o.dueDate ? String(o.dueDate) : null,
    amountDue: o.status === "READY" ? positiveDiff(total, paid).toString() : null,
    hasDelivery: o.hasDelivery,
    deliveryFee: o.deliveryCost ?? "0",
    deliveryFeeCollection: o.deliveryFeeCollection ?? "COURIER",
  });
}

export function printWoFromCard(o: WO | Detail, opts?: { hideFinancials?: boolean; hidePrices?: boolean }) {
  const effectiveTotal = effectiveWoTotal(o);
  const effectivePaid = effectiveWoDeposit(o);
  const remainingDue = computeWorkOrderRemainingDue(o).toFixed(2);
  const specs = (o as { customizationText?: string | null }).customizationText ?? undefined;
  const extraTotal = (o as { extraTotal?: string | null }).extraTotal ?? null;
  const extraCharges =
    (o as { extraCharges?: { lines?: Array<{ description: string; amount: string | number }> } | null })
      .extraCharges?.lines ?? [];
  const basePrice =
    extraTotal && D(extraTotal).gt(0)
      ? round2(D(effectiveTotal).minus(D(extraTotal)).clamp(0, Infinity)).toFixed(2)
      : effectiveTotal;
  const items = [
    {
      name: `${o.title} (${formatQuantity(o.quantity)} نسخة)`,
      unit: "مهمة",
      quantity: 1,
      unitPrice: basePrice,
      total: basePrice,
    },
    ...extraCharges.map((ec) => ({
      name: `أجر إضافي: ${ec.description}`,
      unit: "خدمة",
      quantity: 1,
      unitPrice: String(ec.amount),
      total: String(ec.amount),
    })),
  ];
  const ok = printWorkOrder({
    woNumber: o.orderNumber,
    woDate: o.createdAt ? String(o.createdAt).slice(0, 10) : undefined,
    dueDate: o.dueDate ? String(o.dueDate).slice(0, 10) : undefined,
    status: o.status,
    employeeName: o.createdByName?.trim() || "موظف الخدمة",
    customerName: o.customerName,
    customerPhone: o.customerPhone,
    jobType: o.title,
    specs,
    items,
    subtotal: effectiveTotal,
    total: effectiveTotal,
    deposit: D(effectivePaid ?? 0).gt(0) ? effectivePaid : null,
    remainingDue,
    extraTotal: extraTotal && D(extraTotal).gt(0) ? extraTotal : null,
    extraCharges: extraCharges.map((ec) => ({ label: ec.description, amount: ec.amount })),
    hasDelivery: Boolean(o.hasDelivery),
    deliveryFee: o.deliveryCost ?? null,
    deliveryFeeCollection: (o.deliveryFeeCollection as "COURIER" | "COUNTER" | "SHOP" | null) ?? null,
    hideFinancials: Boolean(opts?.hideFinancials || opts?.hidePrices),
  });
  if (!ok) {
    notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }
}

export function printWoShippingLabel(o: {
  orderNumber: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  deliveryGovernorate?: string | null;
  salePrice: string;
  deposit: string | null;
  effectiveSalePrice?: string | null;
  effectiveDeposit?: string | null;
  invoiceTotal?: string | null;
  invoicePaidAmount?: string | null;
  quantity: number;
  title: string;
  createdAt: Date | string | null;
  hasDelivery?: boolean | null;
  deliveryCost?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  heldDeliveryFee?: string | number | null;
  paidShippingFee?: string | number | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
}) {
  if (o.hasDelivery === false) {
    notify.err("هذا الطلب استلام من الفرع بلا توصيل؛ فعّل التوصيل أولاً لطباعة ملصق الشحن");
    return;
  }
  const effectiveTotal = effectiveWoTotal(o);
  const effectivePaid = effectiveWoDeposit(o);
  const goodsDueDec = positiveDiff(effectiveTotal, effectivePaid);
  const isFreeDelivery = o.deliveryFree === true;
  const rawFeeCollection = o.deliveryFeeCollection ?? "COURIER";
  const feeCollection =
    isFreeDelivery || rawFeeCollection === "SHOP" ? "SHOP" : rawFeeCollection;
  const hasDeliveryEnabled = o.hasDelivery ?? true;
  const feeDec = hasDeliveryEnabled ? round2(D(o.deliveryCost ?? 0)) : D(0);
  const explicitPaidFeeDec = round2(D(o.paidShippingFee ?? o.heldDeliveryFee ?? 0));
  const doorCourierFeeDec =
    feeCollection === "COURIER" && feeDec.gt(0)
      ? Decimal.max(0, round2(feeDec.minus(explicitPaidFeeDec)))
      : D(0);
  const isCredit =
    o.paymentMode === "CREDIT" && o.collectCreditOnDelivery !== true;
  const totalAtDoorDec = isCredit
    ? doorCourierFeeDec
    : round2(goodsDueDec.plus(doorCourierFeeDec));
  const origin = publicVerificationOrigin(typeof window !== "undefined" ? window.location.origin : "");
  const data: ShippingLabelData = {
    orderNumber: o.orderNumber,
    customerName: o.customerName,
    customerPhone: o.customerPhone,
    governorate: o.deliveryGovernorate ?? o.governorate ?? null,
    addressText: o.deliveryAddress ?? null,
    total: totalAtDoorDec.toFixed(2),
    subtotal: effectiveTotal,
    shippingFee: feeDec.gt(0) ? feeDec.toFixed(2) : null,
    feeCollection: hasDeliveryEnabled ? feeCollection : null,
    paidShippingFee:
      hasDeliveryEnabled && feeCollection === "COUNTER" && explicitPaidFeeDec.gt(0)
        ? explicitPaidFeeDec.toFixed(2)
        : null,
    ...(isFreeDelivery
      ? {
          freeShippingPromo: true,
          waivedShippingAmount:
            o.deliveryWaivedAmount ?? (feeDec.gt(0) ? feeDec.toFixed(2) : null),
        }
      : {
          shopBorneDelivery: Boolean(hasDeliveryEnabled) && feeCollection === "SHOP",
        }),
    creditAmount: isCredit && goodsDueDec.gt(0) ? goodsDueDec.toFixed(2) : null,
    paymentState: resolveShippingLabelPaymentState(totalAtDoorDec.toNumber(), {
      isCredit: isCredit && goodsDueDec.gt(0),
    }),
    paidAmount: D(effectivePaid ?? 0).gt(0) ? effectivePaid : null,
    qrUrl: o.orderNumber && origin ? `${origin}/verify?ref=${encodeURIComponent(o.orderNumber)}` : null,
    createdAt: o.createdAt,
    items: [{ productName: o.title, unitName: "", quantity: String(o.quantity) }],
  };
  void printShippingLabel(data).then((r) => {
    if (!r.ok) notify.err("افسح مانع النوافذ المنبثقة لطباعة ملصق الشحن");
  });
}

export function printWoThermalFromCard(o: WO | Detail, opts?: { hideFinancials?: boolean; hidePrices?: boolean }) {
  const effectiveTotal = effectiveWoTotal(o);
  const effectivePaid = effectiveWoDeposit(o);
  const effectiveBalance = positiveDiff(effectiveTotal, effectivePaid).toFixed(2);
  const specs = (o as { customizationText?: string | null }).customizationText ?? undefined;
  const extraLines =
    (o as { extraCharges?: { lines?: Array<{ description: string; amount: string | number }> } | null })
      .extraCharges?.lines ?? [];
  const extraTotal = (o as { extraTotal?: string | null }).extraTotal ?? null;
  const hideFin = Boolean(opts?.hideFinancials || opts?.hidePrices);
  const extraNote =
    !hideFin && extraLines.length > 0
      ? `أجور إضافية: ${extraLines.map((l) => `${l.description} (${fmtAr(l.amount)} د.ع)`).join("، ")}`
      : !hideFin && extraTotal && D(extraTotal).gt(0)
        ? `أجور إضافية: ${fmtAr(extraTotal)} د.ع`
        : null;
  void printWorkOrderReceipt({
    orderNumber: o.orderNumber,
    orderDate: o.createdAt ? String(o.createdAt).slice(0, 10) : undefined,
    dueDate: o.dueDate ? String(o.dueDate).slice(0, 10) : undefined,
    status: o.status,
    employeeName: o.createdByName?.trim() || "موظف الخدمة",
    customerName: o.customerName ?? undefined,
    customerPhone: o.customerPhone ?? undefined,
    jobTitle: o.title,
    quantity: o.quantity ? `${formatQuantity(o.quantity)} نسخة` : undefined,
    specs,
    total: effectiveTotal,
    paidUpfront: D(effectivePaid ?? 0).gt(0) ? effectivePaid : null,
    balanceDue: effectiveBalance,
    hasDelivery: Boolean(o.hasDelivery),
    deliveryFee: o.deliveryCost ?? null,
    deliveryFeeCollection: o.deliveryFeeCollection ?? null,
    deliveryAddress: (o as { deliveryAddress?: string | null }).deliveryAddress ?? null,
    notes: extraNote,
    hideFinancials: hideFin,
  });
}
