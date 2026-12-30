import { fmtBaghdadDate, fmtBaghdadDateTime, fmtBaghdadTime, type DateInput } from "@/lib/date";
import { governorateById } from "@shared/governorates";
import { D, round2 } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import type { ReceiptBrowserData } from "./print";
import { variantDescriptor } from "@shared/variantDisplay";
import {
  buildWorkOrderInvoiceItemName,
  type WorkOrderInvoiceSpecSnapshot,
} from "@shared/workOrderInvoiceContract";
import {
  invoicePrintAmounts,
  isHeldDeliveryFeeReference,
  netPrintedGoodsPaymentLegs,
  normalizePrintedExtraCharges,
} from "./receiptLayoutInvoiceAmounts";
import { deriveInvoicePromoSummary } from "./promoPrintSummary";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";

export interface InvoiceReceiptSource {
  id?: number;
  invoiceNumber: string;
  invoiceDate: DateInput;
  customerName?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  deliveryGovernorate?: string | null;
  salespersonName?: string | null;
  /** G3 (١١/٨): رقم الوردية التي أُنشئت عليها الفاتورة — يُطبع في ترويسة إيصال إعادة الطباعة
   *  ليوثّق أصل المعاملة (invoices.shiftId). */
  shiftId?: number | null;
  workOrderNumber?: string | null;
  notes?: string | null;
  workOrder?: {
    orderNumber?: string | null;
    title?: string | null;
    customizationText?: string | null;
    quantity?: number | null;
  } | null;
  subtotal: string | number;
  discountAmount?: string | number | null;
  taxAmount?: string | number | null;
  cashRounding?: string | number | null;
  cashRoundingAdjustment?: string | number | null;
  heldDeliveryFee?: string | number | null;
  total: string | number;
  paidAmount?: string | number | null;
  returnedTotal?: string | number | null;
  status?: string | null;
  paymentMethod?: string | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  correctionAudit?: {
    originalInvoiceNumber: string;
    requestedBy?: number | null;
    requestedByName?: string | null;
    requestedAt?: DateInput | null;
    reviewedBy?: number | null;
    reviewedByName?: string | null;
    reviewedAt?: DateInput | null;
  } | null;
  /** ٨/٨ — توصيل الاستقبال (COURIER/COD): الأجرة على الإرسالية لا الفاتورة — إفصاحٌ للزبون على
   *  الإيصال المُعاد طبعه (يُصوَّر ويُرسَل). عرضٌ فقط — لا يمسّ الإجمالي/الإيراد. */
  courierName?: string | null;
  courierFee?: string | number | null;
  courierFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  consignmentStatus?: string | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  items: {
    productName?: string | null;
    itemNameSnapshot?: string | null;
    specSnapshotJson?: WorkOrderInvoiceSpecSnapshot | null;
    variantName?: string | null;
    color?: string | null;
    size?: string | null;
    variantKind?: string | null;
    sku?: string | null;
    unitName?: string | null;
    baseUnitName?: string | null;
    baseQuantity?: string | number | null;
    quantity: string | number;
    unitPrice: string | number;
    total: string | number;
    /** هدايا الفاتورة (0149): يُوسَم الاسم بـ«هدية» في الإيصال الحراريّ (السعر صفر أصلاً). */
    isGift?: boolean | null;
    promotionId?: number | null;
    promotionDiscount?: string | number | null;
    promotionName?: string | null;
  }[];
  bounceBackCoupon?: ReceiptBrowserData["bounceBackCoupon"];
  /** الأجور الإضافية المقبوضة مع الفاتورة (اختياري) */
  extraCharges?: InvoiceExtraChargesSummary | null;
  /** تفصيل دفعات الفاتورة جاهز للعرض (اختياري) */
  paymentLegs?: ReceiptBrowserData["paymentLegs"];
  /** سجل إيصالات الفاتورة من `sales.get` لبناء تفصيل الدفعات تلقائياً عند الطباعة */
  payments?: Array<{
    direction?: string | null;
    status?: string | null;
    amount: string | number;
    paymentMethod?: string | null;
    referenceNumber?: string | null;
    isExtraCharge?: boolean | null;
  }> | null;
}

function receiptSpecText(
  spec?: WorkOrderInvoiceSpecSnapshot | null,
  fallback?: string | null,
): string | null {
  if (spec) {
    const parts = [
      spec.dimensionsLabel ? `المقاس: ${spec.dimensionsLabel}` : null,
      spec.mediaName ? `الخامة: ${spec.mediaName}` : null,
      spec.finishingLabels?.length ? spec.finishingLabels.join("، ") : null,
      spec.customizationText &&
      spec.customizationText !== spec.dimensionsLabel &&
      spec.customizationText !== spec.mediaName
        ? spec.customizationText
        : null,
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(" · ");
  }
  const clean = fallback?.trim();
  return clean || null;
}

/**
 * يعيد بناء إيصال الكاشير من لقطة الفاتورة المحفوظة؛ لا ينشئ بيعاً أو دفعة جديدة.
 * القيم المالية الحالية (المدفوع/المرتجع) تمنع أن تعرض النسخة المعاد طباعتها ذمة غير صحيحة.
 */
export function invoiceToReceipt(d: InvoiceReceiptSource): ReceiptBrowserData {
  const paid = D(d.paidAmount ?? 0);
  const normalizedExtra = normalizePrintedExtraCharges(d.extraCharges);
  const amounts = invoicePrintAmounts({ ...d, extraCharges: normalizedExtra });
  const extraTotals = resolvePrintedExtraChargesTotals({
    goodsTotal: d.total,
    goodsCurrentTotal: amounts.currentTotal,
    goodsPaid: d.paidAmount,
    goodsRemaining: amounts.remainingAmount,
    courierGoodsDue: amounts.courierGoodsDue,
    paymentMode: d.paymentMode,
    collectCreditOnDelivery: d.collectCreditOnDelivery,
    isDead: amounts.dead,
    paymentMethod: d.paymentMethod,
    extraCharges: normalizedExtra,
    formatMethod: paymentMethodLabel,
  });
  const credit = D(amounts.remainingAmount);
  const combinedRemaining = D(extraTotals.combinedRemaining);
  const dlvFeeRows = Array.isArray(d.payments)
    ? d.payments.filter(
        (p) =>
          (!p.status || p.status === "COMPLETED") &&
          isHeldDeliveryFeeReference(p.referenceNumber),
      )
    : [];
  const heldDeliveryFeeVal =
    d.heldDeliveryFee != null
      ? d.heldDeliveryFee
      : Array.isArray(d.payments)
        ? round2(
            dlvFeeRows
              .reduce(
                (sum, p) =>
                  p.direction === "OUT"
                    ? sum.minus(D(p.amount ?? 0))
                    : sum.plus(D(p.amount ?? 0)),
                D(0),
              )
              .clamp(0, Infinity),
          ).toFixed(2)
        : "0.00";
  const heldDeliveryFeeMethod = (() => {
    const inFee = dlvFeeRows.filter((p) => (p.direction ?? "IN") === "IN" && D(p.amount ?? 0).gt(0));
    if (inFee.length === 0) return null;
    return inFee.some((p) => /CASH|نقد/i.test(p.paymentMethod ?? ""))
      ? "CASH"
      : (inFee[0]?.paymentMethod ?? null);
  })();
  const heldOrCounterFeeD = !amounts.dead
    ? D(heldDeliveryFeeVal).clamp(0, Infinity)
    : D(0);
  const isCod = d.paymentMode === "COD" || d.collectCreditOnDelivery === true;
  const isZeroUpfrontCod =
    isCod &&
    D(extraTotals.combinedPaid ?? 0).lte(0) &&
    heldOrCounterFeeD.lte(0) &&
    combinedRemaining.gt(0);
  const paymentMethodDisplay = isZeroUpfrontCod
    ? "الدفع عند الاستلام"
    : d.paymentMethod
      ? paymentMethodLabel(d.paymentMethod)
      : (isCod && combinedRemaining.gt(0))
        ? "الدفع عند الاستلام"
        : null;

  const derivedLegs = d.paymentLegs && d.paymentLegs.length > 0
    ? d.paymentLegs
    : (() => {
        const inPayments = netPrintedGoodsPaymentLegs(d.payments);
        if (inPayments.length <= 1 && d.paymentMethod !== "MIXED") return null;
        return inPayments.map((p) => ({
          method: paymentMethodLabel(p.paymentMethod ?? null),
          amount: p.amount,
          reference: p.referenceNumber ?? null,
        }));
      })();

  const resolvedWoNumber =
    d.workOrder?.orderNumber?.trim() || d.workOrderNumber?.trim() || null;

  const mappedItems: ReceiptBrowserData["items"] =
    d.items.length > 0
      ? d.items.map((item) => {
          const baseTitle = item.itemNameSnapshot?.trim() || item.productName?.trim() || "منتج";
          // اللقطة عنوان المنتج/الأمر فقط؛ واصف الصنف يبقى لسطور البضاعة كي تتميّز ألوانها ومقاساتها.
          const desc = variantDescriptor({
            productName: baseTitle,
            variantName: item.variantName,
            color: item.color,
            size: item.size,
            variantKind: item.variantKind,
            sku: item.sku,
          });
          return {
            name: [
              baseTitle,
              desc || null,
              item.unitName && item.unitName.trim() !== "قطعة"
                ? `(${item.unitName.trim()})`
                : null,
              item.isGift ? "هدية مجاناً" : null,
            ]
              .filter(Boolean)
              .join(" — "),
            specText: receiptSpecText(
              item.specSnapshotJson,
              d.items.length === 1 ? d.workOrder?.customizationText : null,
            ),
            unitName: item.unitName,
            baseUnitName: item.baseUnitName,
            baseQuantity: item.baseQuantity,
            barcode: (item as { barcode?: string | null }).barcode ?? null,
            sku: item.sku ?? null,
            quantity: D(item.quantity).toNumber(),
            price: item.unitPrice,
            total: item.total,
          };
        })
      : resolvedWoNumber || d.workOrder?.title?.trim() || d.notes?.trim()
        ? (() => {
            const qty = Math.max(1, Number(d.workOrder?.quantity ?? 1));
            return [
              {
                name: buildWorkOrderInvoiceItemName({
                  orderNumber: resolvedWoNumber,
                  title: d.workOrder?.title ?? null,
                  fallbackLabel: d.notes ?? null,
                }),
                specText: receiptSpecText(null, d.workOrder?.customizationText ?? null),
                unitName: "طلب",
                quantity: qty,
                price: round2(D(d.subtotal).div(qty)).toFixed(2),
                total: d.subtotal,
              },
            ];
          })()
        : [];

  const trimmedNotes = d.notes?.trim() || null;
  const dedupedNotes =
    trimmedNotes && mappedItems.length === 1 && mappedItems[0]!.name.trim() === trimmedNotes
      ? null
      : trimmedNotes;

  const govName = d.deliveryGovernorate?.trim()
    ? (governorateById(d.deliveryGovernorate.trim())?.name ?? d.deliveryGovernorate.trim())
    : "";
  const rawAddr = d.deliveryAddress?.trim() || d.customerAddress?.trim() || "";
  const resolvedAddress =
    govName && rawAddr && !rawAddr.includes(govName)
      ? `${govName} — ${rawAddr}`
      : rawAddr || govName || null;
  const resolvedPhone =
    d.recipientPhone?.trim() || d.customerPhone?.trim() || null;
  const resolvedCustomerName =
    d.customerName?.trim() || d.recipientName?.trim() || null;

  return {
    receiptNumber: d.invoiceNumber,
    ...(d.id != null ? { invoiceId: d.id } : {}),
    date: fmtBaghdadDate(d.invoiceDate),
    time: fmtBaghdadTime(d.invoiceDate),
    cashierName: d.salespersonName ?? null,
    customerName: resolvedCustomerName,
    ...(resolvedPhone ? { customerPhone: resolvedPhone } : {}),
    ...(resolvedAddress ? { customerAddress: resolvedAddress } : {}),
    shiftId: d.shiftId ?? null,
    workOrderNumber: resolvedWoNumber,
    notes: dedupedNotes,
    items: mappedItems,
    subtotal: d.subtotal,
    discount: d.discountAmount ?? null,
    tax: d.taxAmount ?? null,
    cashRounding: d.cashRounding ?? d.cashRoundingAdjustment ?? null,
    ...(heldDeliveryFeeVal != null ? { heldDeliveryFee: heldDeliveryFeeVal } : {}),
    ...(heldDeliveryFeeMethod ? { heldDeliveryFeeMethod } : {}),
    total: d.total,
    status: d.status ?? null,
    returnedTotal: amounts.returnedTotal,
    currentTotal: amounts.currentTotal,
    remainingAmount: amounts.remainingAmount,
    paid: paid.toString(),
    credit: credit.gt(0) ? credit.toString() : null,
    paymentMode: d.paymentMode ?? null,
    collectCreditOnDelivery: d.collectCreditOnDelivery,
    paymentMethod: paymentMethodDisplay,
    ...(derivedLegs && derivedLegs.length > 0 ? { paymentLegs: derivedLegs } : {}),
    revision: d.correctionAudit ? {
      originalReceiptNumber: d.correctionAudit.originalInvoiceNumber,
      revisedAt: d.correctionAudit.requestedAt ? fmtBaghdadDateTime(d.correctionAudit.requestedAt) : "غير موثّق",
      revisedByName: d.correctionAudit.requestedByName?.trim()
        ? d.correctionAudit.requestedByName.trim()
        : d.correctionAudit.requestedBy != null
          ? `موظف #${d.correctionAudit.requestedBy}`
          : "حساب غير موثّق",
      approvedByName: d.correctionAudit.reviewedByName?.trim()
        ? d.correctionAudit.reviewedByName.trim()
        : d.correctionAudit.reviewedBy != null
          ? `موظف #${d.correctionAudit.reviewedBy}`
          : null,
      approvedAt: d.correctionAudit.reviewedAt ? fmtBaghdadDateTime(d.correctionAudit.reviewedAt) : null,
    } : null,
    delivery:
      d.courierName &&
      d.consignmentStatus !== "CANCELLED" &&
      (D(d.courierFee ?? 0).gt(0) || d.courierFeeCollection === "SHOP" || d.deliveryFree === true || Boolean(resolvedAddress))
        ? {
            partyName: d.courierName,
            fee: d.courierFee ?? "0",
            feeCollection: d.courierFeeCollection ?? "COURIER",
            ...(resolvedAddress ? { address: resolvedAddress } : {}),
          }
        : null,
    promoSummary: deriveInvoicePromoSummary(d),
    bounceBackCoupon: d.bounceBackCoupon ?? null,
    extraCharges: normalizedExtra,
  };
}
