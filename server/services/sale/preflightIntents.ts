/**
 * عقد تنقية نيّات البيع التمهيدية (Preflight Sale Intents) قبل الترحيل/الاسترداد.
 * يحافظ صراحةً على `serviceCharges` و`approvedChargeAllocations` و`chargePayments` (CR-01)
 * مع عزل مواد المصادقة المؤقتة (`managerApproval`).
 */
export const ALLOWED_TOP_LEVEL_SALE_FIELDS = new Set<string>([
  "branchId",
  "shiftId",
  "sourceType",
  "clientRequestId",
  "deviceId",
  "trackingNumber",
  "siblingIndex",
  "customerId",
  "contactName",
  "contactPhone",
  "priceTier",
  "lines",
  "invoiceDiscount",
  "deliveryFee",
  "deliveryFree",
  "deliveryWaivedAmount",
  "freeShippingPromotionId",
  "taxRatePercent",
  "payment",
  "payments",
  "preCollected",
  "salesRepId",
  "attribution",
  "attributionMode",
  "assistedByUserId",
  "couponCode",
  "notes",
  "dueDate",
  "cashRoundIQD",
  "cashRoundingBasketOthers",
  "delivery",
  "deliveryFeeHeld",
  "deliveryFeeTender",
  "extraCharges",
  "serviceCharges",
  "approvedChargeAllocations",
  "chargePayments",
  "creditApproved",
  "priceOverrideApproved",
]);

const ALLOWED_SALE_LINE_FIELDS = new Set<string>([
  "variantId",
  "productUnitId",
  "quantity",
  "unitPriceOverride",
  "discountPercent",
  "discountAmount",
  "promotionId",
  "promotionDiscount",
  "cashierDiscountAmount",
  "unitCostOverride",
  "isGift",
  "recipeSelections",
  "sku",
  "barcode",
  "productName",
]);

const ALLOWED_PAYMENT_LEG_FIELDS = new Set<string>([
  "amount",
  "method",
  "reference",
  "externalPaymentAttemptId",
  "externalPaymentDeviceId",
]);

function sanitizeRecordFields(
  raw: unknown,
  allowed: ReadonlySet<string>,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Array.from(allowed)) {
    if (key in src && src[key] !== undefined) {
      out[key] = structuredClone(src[key]);
    }
  }
  return out;
}

export function sanitizePreflightSalePayload(
  rawPayload: unknown,
): Record<string, unknown> {
  if (!rawPayload || typeof rawPayload !== "object") return {};
  const src = rawPayload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (
      key === "managerApproval" ||
      !ALLOWED_TOP_LEVEL_SALE_FIELDS.has(key) ||
      value === undefined
    ) {
      continue;
    }
    if (key === "lines" && Array.isArray(value)) {
      out.lines = value.map((line) =>
        sanitizeRecordFields(line, ALLOWED_SALE_LINE_FIELDS),
      );
    } else if (key === "payment" && value && typeof value === "object") {
      out.payment = sanitizeRecordFields(value, ALLOWED_PAYMENT_LEG_FIELDS);
    } else if (key === "payments" && Array.isArray(value)) {
      out.payments = value.map((leg) =>
        sanitizeRecordFields(leg, ALLOWED_PAYMENT_LEG_FIELDS),
      );
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}
