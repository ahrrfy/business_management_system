import { D } from "@/lib/money";
import { publicVerificationOrigin } from "@/lib/siteHosts";
import { docBarcode } from "@shared/documentNumber";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import type { ShippingLabelData } from "./shippingLabel";
import {
  invoicePrintAmounts,
  normalizePrintedExtraCharges,
} from "./receiptLayoutInvoiceAmounts";
import { invoiceDeliveryCollection } from "@shared/invoiceDeliveryCollection";

export interface InvoiceShippingLabelSource {
  invoiceNumber: string;
  invoiceDate: Date | string;
  total: string | number;
  paidAmount?: string | number | null;
  returnedTotal?: string | number | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  status?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  deliveryGovernorate?: string | null;
  courierName?: string | null;
  courierFee?: string | number | null;
  courierFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFee?: string | number | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  externalTrackingRef?: string | null;
  qrPayload?: string | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
  items: Array<{
    productName?: string | null;
    variantName?: string | null;
    unitName?: string | null;
    quantity: string | number;
  }>;
}

/** يحوّل حقيقة الفاتورة البديلة إلى ليبل شحن؛ COD هو المتبقي الفعلي (بما فيه الأجور الإضافية غير المسددة) لا إجمالي البيع. */
export function invoiceToShippingLabel(invoice: InvoiceShippingLabelSource): ShippingLabelData {
  const normalizedExtra = normalizePrintedExtraCharges(invoice.extraCharges);
  const facts = invoicePrintAmounts({ ...invoice, extraCharges: normalizedExtra });
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: invoice.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: invoice.paidAmount,
    goodsRemaining: facts.remainingAmount,
    courierGoodsDue: facts.courierGoodsDue,
    paymentMode: invoice.paymentMode,
    collectCreditOnDelivery: invoice.collectCreditOnDelivery,
    isDead: facts.dead,
    extraCharges: normalizedExtra,
  });
  const effectiveFeeCollection =
    invoice.deliveryFree && (invoice.courierFeeCollection == null || invoice.courierFeeCollection === "COURIER")
      ? "SHOP"
      : invoice.courierFeeCollection;
  const collection = invoiceDeliveryCollection({
    remainingAmount: extra.combinedRemaining,
    paymentMode: invoice.paymentMode,
    collectCreditOnDelivery: invoice.collectCreditOnDelivery,
    status: invoice.status,
    fee: invoice.courierFee,
    feeCollection: effectiveFeeCollection,
  });
  const cod = D(collection.atDoorDue);
  const creditDueD = D(collection.creditDue);
  const origin = publicVerificationOrigin(
    typeof window !== "undefined" ? window.location.origin : "",
  );
  return {
    orderNumber: invoice.invoiceNumber,
    barcodeValue: docBarcode("INV", invoice.invoiceNumber),
    customerName: invoice.recipientName ?? invoice.customerName ?? null,
    customerPhone: invoice.recipientPhone ?? invoice.customerPhone ?? null,
    governorate: invoice.deliveryGovernorate ?? null,
    addressText: invoice.deliveryAddress ?? invoice.customerAddress ?? null,
    total: cod.toFixed(2),
    paymentState: facts.dead
      ? "CLOSED"
      : cod.gt(0)
        ? "COD"
        : creditDueD.gt(0)
          ? "CREDIT"
          : "PREPAID",
    ...(creditDueD.gt(0) ? { creditAmount: collection.creditDue } : {}),
    deliveryPartyName: invoice.courierName ?? null,
    externalTrackingRef: invoice.externalTrackingRef ?? null,
    freeShippingPromo: Boolean(
      !facts.dead &&
        (invoice.deliveryFree ||
          (effectiveFeeCollection === "SHOP" && !D(invoice.deliveryFee ?? 0).gt(0))),
    ),
    waivedShippingAmount:
      !invoice.deliveryFree && D(invoice.deliveryFee ?? 0).gt(0)
        ? null
        : (invoice.deliveryWaivedAmount ??
            (effectiveFeeCollection === "SHOP" ? invoice.courierFee : null)),
    qrUrl: invoice.qrPayload
      ? (origin ? `${origin}/verify?payload=${encodeURIComponent(invoice.qrPayload)}` : invoice.qrPayload)
      : null,
    createdAt: invoice.invoiceDate,
    items: invoice.items.map((item) => ({
      productName: [item.productName ?? "صنف", item.variantName].filter(Boolean).join(" — "),
      unitName: item.unitName ?? "وحدة",
      quantity: String(item.quantity),
    })),
  };
}
