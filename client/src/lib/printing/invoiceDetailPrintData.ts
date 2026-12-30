import { allocateLineTax } from '@/components/invoice/totals';
import { D, round2 } from '@/lib/money';
import { CREDIT_PAYMENT_LABEL, paymentMethodLabel } from '@/lib/paymentMethod';
import { variantDisplayName } from '@shared/variantDisplay';
import {
  buildWorkOrderInvoiceItemName,
  type WorkOrderInvoiceSpecSnapshot,
} from '@shared/workOrderInvoiceContract';
import type { RouterOutputs } from '@/lib/trpc';
import type { InvoicePrintData } from './printTemplates';
import {
  formatDigitalItemSpecText,
  type DigitalReceiptDetail,
} from './digitalReceiptLines';
import { invoiceRemaining, isDeadInvoice } from '@shared/predicates';
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from '@shared/checkoutCharges';
import {
  isHeldDeliveryFeeReference,
  netPrintedGoodsPaymentLegs,
  normalizePrintedExtraCharges,
} from './receiptLayoutInvoiceAmounts';
import { deriveInvoicePromoSummary } from './promoPrintSummary';

type SavedInvoice = NonNullable<RouterOutputs['sales']['get']>;
type SavedItem = SavedInvoice['items'][number];
type PrintSource = Pick<SavedInvoice, 'invoiceNumber' | 'subtotal' | 'total' | 'status'> &
  Partial<Pick<SavedInvoice, 'invoiceDate' | 'customerName' | 'customerPhone' | 'customerAddress' |
    'customerId' | 'customerBalance' | 'salespersonName' | 'paymentMethod' | 'paymentMode' |
    'discountAmount' | 'taxAmount' | 'taxRatePercent' | 'paidAmount' | 'returnedTotal' |
    'qrPayload' | 'deliveryFee' | 'deliveryFree' | 'deliveryWaivedAmount' | 'courierName' |
    'courierFee' | 'courierFeeCollection' | 'consignmentStatus' | 'collectCreditOnDelivery' |
    'notes' | 'workOrderNumber'>> & {
      cashRoundingAdjustment?: string | number | null;
      cashRounding?: string | number | null;
      heldDeliveryFee?: string | number | null;
      payments?: Array<SavedInvoice['payments'][number] & { isExtraCharge?: boolean | null }> | null;
      extraCharges?: InvoiceExtraChargesSummary | null;
      digitalDetails?: readonly DigitalReceiptDetail[] | null;
      workOrder?: {
        orderNumber?: string | null;
        title?: string | null;
        customizationText?: string | null;
        quantity?: number | null;
      } | null;
      items: (Pick<SavedItem, 'quantity' | 'unitPrice' | 'total'> &
        Partial<Pick<SavedItem, 'id' | 'productName' | 'variantName' | 'color' | 'size' | 'variantKind' |
          'sku' | 'unitName' | 'baseUnitName' | 'baseQuantity' | 'isGift' | 'barcode' | 'promotionId' | 'promotionDiscount'> & {
          itemNameSnapshot?: string | null;
          specSnapshotJson?: WorkOrderInvoiceSpecSnapshot | null;
          promotionName?: string | null;
        }>)[];
    };

function formatSpecSnapshotForPrint(
  spec?: WorkOrderInvoiceSpecSnapshot | null,
  fallbackCustomization?: string | null,
): string | null {
  if (spec) {
    const parts = [
      spec.dimensionsLabel ? `المقاس: ${spec.dimensionsLabel}` : null,
      spec.mediaName ? `الخامة: ${spec.mediaName}` : null,
      spec.finishingLabels?.length ? `التشطيب: ${spec.finishingLabels.join('، ')}` : null,
      spec.customizationText &&
      spec.customizationText !== spec.dimensionsLabel &&
      spec.customizationText !== spec.mediaName
        ? spec.customizationText
        : null,
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' · ');
  }
  const cleanFallback = fallbackCustomization?.trim();
  return cleanFallback || null;
}

export function invoiceDetailPrintData(
  data: PrintSource,
  companyTaxId: string | null,
  digitalDetails?: readonly DigitalReceiptDetail[] | null,
): InvoicePrintData {
    const resolvedWoNumber =
      data.workOrder?.orderNumber?.trim() || data.workOrderNumber?.trim() || null;

    const effectiveRawItems: PrintSource['items'] =
      data.items.length > 0
        ? data.items
        : resolvedWoNumber || data.workOrder?.title?.trim() || data.notes?.trim()
          ? [
              {
                productName: buildWorkOrderInvoiceItemName({
                  orderNumber: resolvedWoNumber,
                  title: data.workOrder?.title ?? null,
                  fallbackLabel: data.notes ?? null,
                }),
                specSnapshotJson: null,
                quantity: String(Math.max(1, Number(data.workOrder?.quantity ?? 1))),
                unitPrice: round2(
                  D(data.subtotal).div(Math.max(1, Number(data.workOrder?.quantity ?? 1))),
                ).toFixed(2),
                total: String(data.subtotal),
                unitName: 'طلب',
                baseUnitName: null,
                isGift: false,
                barcode: resolvedWoNumber ? `WO-${resolvedWoNumber}` : null,
              },
            ]
          : [];

    // توزيع ضريبة الفاتورة على السطور لعمود «الضريبة» في القالب الرسمي.
    const afterDisc = round2(
      D(data.subtotal).minus(D(data.discountAmount ?? "0")),
    ).toFixed(2);
    const shares = allocateLineTax(
      effectiveRawItems.map((it) => ({ total: String(it.total) })),
      String(data.taxAmount ?? "0"),
      afterDisc,
    );
    const inPayments = netPrintedGoodsPaymentLegs(data.payments);
    const paymentLegs =
      inPayments.length > 1 || (data.paymentMethod === "MIXED" && inPayments.length > 0)
        ? inPayments.map((p) => ({
            method: paymentMethodLabel(p.paymentMethod),
            amount: p.amount,
            reference: p.referenceNumber ?? null,
          }))
        : null;

    const effectiveDigital = digitalDetails ?? data.digitalDetails ?? null;
    const digitalByItemId = new Map<number, DigitalReceiptDetail>();
    const unmatchedDigital: DigitalReceiptDetail[] = [];
    for (const d of effectiveDigital ?? []) {
      if (d.invoiceItemId != null && Number.isFinite(Number(d.invoiceItemId))) {
        digitalByItemId.set(Number(d.invoiceItemId), d);
      } else {
        unmatchedDigital.push(d);
      }
    }
    const itemsLackIds = effectiveRawItems.every((it) => it.id == null);
    const fallbackPool = itemsLackIds && effectiveDigital?.length
      ? [...effectiveDigital]
      : unmatchedDigital;

    const mappedItems = effectiveRawItems.map((it, i) => {
      const baseName = it.itemNameSnapshot?.trim() || it.productName || "";
      // لقطة الاسم عنوانٌ أساسي على مستوى المنتج/أمر الشغل؛ نُبقي واصف الصنف (اللون/المقاس/المتغير)
      // لسطور البضاعة كي لا تتطابق أصناف المنتج الواحد في النسخة المطبوعة.
      const displayName = variantDisplayName({
        productName: baseName,
        variantName: it.variantName,
        color: it.color,
        size: it.size,
        variantKind: it.variantKind,
        sku: it.sku,
      });
      const baseSpecText = formatSpecSnapshotForPrint(
        it.specSnapshotJson,
        effectiveRawItems.length === 1 ? data.workOrder?.customizationText : null,
      );
      let matchedDigital =
        it.id != null ? digitalByItemId.get(Number(it.id)) : undefined;
      if (!matchedDigital && fallbackPool.length > 0) {
        const nameIdx = fallbackPool.findIndex(
          (cand) =>
            cand.lineName.trim() === baseName.trim() ||
            cand.lineName.trim() === displayName.trim(),
        );
        if (nameIdx >= 0) {
          matchedDigital = fallbackPool.splice(nameIdx, 1)[0];
        } else if (
          itemsLackIds &&
          (effectiveDigital?.length ?? 0) === effectiveRawItems.length
        ) {
          matchedDigital = fallbackPool.shift();
        }
      }
      const digitalSpecText = matchedDigital
        ? formatDigitalItemSpecText(matchedDigital, {
            invoiceDate: data.invoiceDate ?? null,
          })
        : null;
      const specText =
        [baseSpecText, digitalSpecText].filter(Boolean).join(' · ') || null;
      return {
        productName: displayName,
        specText,
        unitName: it.unitName,
        baseUnitName: it.baseUnitName,
        baseQuantity: it.baseQuantity,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        total: it.total,
        taxAmount: shares[i] ?? "0",
        isGift: it.isGift,
        barcode: it.barcode ?? it.sku ?? null,
      };
    });

    const trimmedNotes = data.notes?.trim() || null;
    const dedupedNotes =
      trimmedNotes && mappedItems.length === 1 && mappedItems[0]!.productName.trim() === trimmedNotes
        ? null
        : trimmedNotes;

    const normalizedExtra = normalizePrintedExtraCharges(data.extraCharges);
    const dead = isDeadInvoice(data.status);
    const remainingStr = dead
      ? '0.00'
      : round2(invoiceRemaining({ total: data.total, returnedTotal: data.returnedTotal, paidAmount: data.paidAmount })).clamp(0, Infinity).toFixed(2);
    const currentTotalStr = dead
      ? '0.00'
      : round2(D(data.total).minus(D(data.returnedTotal))).clamp(0, Infinity).toFixed(2);
    const isCodTerms = data.paymentMode === 'COD' || data.collectCreditOnDelivery === true;
    const isCreditTerms = !isCodTerms && data.paymentMode === 'CREDIT';
    const effectivePaymentMethod =
      data.paymentMethod || (isCreditTerms ? 'CREDIT' : data.paymentMethod);
    const extraTotals = resolvePrintedExtraChargesTotals({
      goodsTotal: data.total,
      goodsCurrentTotal: currentTotalStr,
      goodsPaid: data.paidAmount,
      goodsRemaining: remainingStr,
      paymentMode: data.paymentMode,
      collectCreditOnDelivery: data.collectCreditOnDelivery,
      isDead: dead,
      paymentMethod: effectivePaymentMethod,
      extraCharges: normalizedExtra,
      formatMethod: paymentMethodLabel,
    });
    const resolvedPaymentMethod = effectivePaymentMethod
      ? paymentMethodLabel(effectivePaymentMethod)
      : !dead && D(normalizedExtra?.total ?? 0).gt(0) && D(extraTotals.combinedRemaining).gt(0)
        ? (isCodTerms ? 'دفع عند الاستلام' : CREDIT_PAYMENT_LABEL)
        : paymentMethodLabel(data.paymentMethod);

    return {
      invoiceNumber: data.invoiceNumber,
      invoiceDate: data.invoiceDate,
      customerName: data.customerName,
      customerPhone: data.customerPhone,
      customerAddress: data.customerAddress,
      customerBalance: data.customerId ? data.customerBalance : null,
      salespersonName: data.salespersonName,
      workOrderNumber: resolvedWoNumber,
      notes: dedupedNotes,
      companyTaxId: companyTaxId,
      paymentMethod: resolvedPaymentMethod,
      paymentLegs,
      paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
      subtotal: data.subtotal,
      discountAmount: data.discountAmount,
      taxAmount: data.taxAmount,
      taxRate: Number(data.taxRatePercent ?? 0),
      cashRoundingAdjustment: data.cashRoundingAdjustment ?? data.cashRounding ?? null,
      heldDeliveryFee:
        data.heldDeliveryFee != null
          ? data.heldDeliveryFee
          : Array.isArray(data.payments)
            ? round2(
                data.payments
                  .filter(
                    (p) =>
                      (!p.status || p.status === 'COMPLETED') &&
                      isHeldDeliveryFeeReference(p.referenceNumber),
                  )
                  .reduce(
                    (sum, p) =>
                      p.direction === 'OUT'
                        ? sum.minus(D(p.amount ?? 0))
                        : sum.plus(D(p.amount ?? 0)),
                    D(0),
                  )
                  .clamp(0, Infinity),
              ).toFixed(2)
            : '0.00',
      total: data.total,
      paidAmount: data.paidAmount,
      status: data.status,
      returnedTotal: data.returnedTotal ?? '0',
      currentTotal: currentTotalStr,
      remainingAmount: remainingStr,
      qrPayload: data.qrPayload ?? null,
      items: mappedItems,
      deliveryFee: data.deliveryFee,
      deliveryFree: data.deliveryFree,
      deliveryWaivedAmount: data.deliveryWaivedAmount,
      extraCharges: normalizedExtra,
      promoSummary: deriveInvoicePromoSummary(data),
      // ٨/٨ — توصيل الاستقبال (COURIER/COD): الأجرة على الإرسالية لا الفاتورة ⇒ نمرّرها للعرض
      // كي تُظهر الفاتورة المطبوعة «المجموع النهائي الذي يدفعه الزبون شاملاً التوصيل».
      courierDelivery:
        data.courierName &&
        (D(data.courierFee ?? 0).gt(0) || data.courierFeeCollection === "SHOP") &&
        data.consignmentStatus !== "CANCELLED"
          ? {
              partyName: data.courierName,
              fee: data.courierFee ?? "0",
              feeCollection:
                data.deliveryFree && (data.courierFeeCollection ?? "COURIER") === "COURIER"
                  ? "SHOP"
                  : (data.courierFeeCollection ?? "COURIER"),
            }
          : null,
    };

}
