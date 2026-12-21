import { D, round2 } from "@/lib/money";
import { stripRecipeSelectionMeta } from "@shared/recipeVariantSelection";
import {
  canCarryReceptionRecipeSelections,
  customizationBasePrice,
  effectivePrice,
  resolveDraftGoodsPricing,
  sanitizeReceptionCustomData,
  type CartLine,
} from "./cartMath";
import { composeCustomizationText } from "@/components/CustomizationDialog";

export interface DraftPayloadContext {
  checkoutCharges?: import("@shared/checkoutCharges").CheckoutChargesInput;
  orderDelivery?: import("@/components/reception/ReceptionTypes").OrderDeliveryValue | null;
  customer: { customerId?: number | null; name?: string | null; phone?: string | null };
  effectiveTier: "RETAIL" | "WHOLESALE" | "GOVERNMENT" | null;
  channel: "OTHER" | "WALK_IN" | "WHATSAPP" | "INSTAGRAM" | "TIKTOK" | "PHONE" | null;
  channelHandle: string;
  linkedConversationId: number | null;
  cart: CartLine[];
  customerIdOverride?: number | null;
}

export function buildDraftPayload(ctx: DraftPayloadContext) {
  const {
    customer,
    effectiveTier,
    channel,
    channelHandle,
    linkedConversationId,
    cart,
    customerIdOverride,
  } = ctx;

  const effectiveCustomerId = customerIdOverride ?? customer.customerId ?? null;
  const header = {
    customerId: effectiveCustomerId,
    contactName: effectiveCustomerId == null ? (customer.name?.trim() || null) : null,
    contactPhone: effectiveCustomerId == null ? (customer.phone?.trim() || null) : null,
    priceTier: effectiveTier,
    channel,
    channelHandle: channelHandle.trim() || null,
    conversationId: linkedConversationId,
    ...(ctx.checkoutCharges===undefined?{}:{checkoutCharges:(ctx.checkoutCharges.serviceCharges?.length||ctx.checkoutCharges.approvedChargeAllocations?.length)?{serviceCharges:ctx.checkoutCharges.serviceCharges??[],approvedChargeAllocations:ctx.checkoutCharges.approvedChargeAllocations??[]}:null}),
    ...(ctx.orderDelivery === undefined
      ? {}
      : {
          orderDelivery: ctx.orderDelivery
            ? {
                ...ctx.orderDelivery,
                fee: ctx.orderDelivery.fee?.trim() ? ctx.orderDelivery.fee.trim() : "0.00",
              }
            : null,
        }),
  };

  const lines = cart.map((c, i) => {
    const eff = round2(D(effectivePrice(c))).toFixed(2);
    if (c.custom) {
      const custom = sanitizeReceptionCustomData(c, c.custom);
      const receiptImg = custom.paymentReceiptImages[0];
      const serializedImages = [
        ...custom.designImages.map((img, ix) => ({ url: img.dataUrl, caption: img.name ?? null, sortOrder: ix })),
        ...(receiptImg?.dataUrl
          ? [{ url: receiptImg.dataUrl, caption: receiptImg.name ?? null, sortOrder: custom.designImages.length, kind: "PAYMENT_RECEIPT" as const }]
          : []),
      ];
      const inlineReceipt = receiptImg?.dataUrl && receiptImg.dataUrl.length <= 8_000 ? [receiptImg] : [];
      return {
        lineKind: "CUSTOM" as const,
        sortOrder: i,
        variantId: c.manualService ? null : (c.row.variantId || null),
        productUnitId: c.manualService ? null : (c.row.productUnitId || null),
        quantity: String(c.qty),
        unitPrice: eff,
        title: custom.title.trim() || c.row.productName,
        customizationText: composeCustomizationText(custom) || null,
        designImages: serializedImages.length ? JSON.stringify(serializedImages) : null,
        printSpec: JSON.stringify({
          ...custom,
          customBasePrice: customizationBasePrice(c),
          designImages: [],
          paymentReceiptImages: inlineReceipt,
          ...(receiptImg?.dataUrl && receiptImg.dataUrl.length <= 8_000 ? { paymentReceiptUrl: receiptImg.dataUrl } : {}),
        }),
        ...(custom.selectedMaterials?.length
          ? {
              materials: custom.selectedMaterials,
              materialsJson: custom.selectedMaterials,
            }
          : {}),
        dueDate: custom.dueDate || null,
        assignedTo: custom.assignedTo ?? null,
      };
    }
    if (c.row.isPrintService) {
      const strippedSelections = canCarryReceptionRecipeSelections(c)
        ? stripRecipeSelectionMeta(c.recipeSelections)
        : undefined;
      return {
        lineKind: "PRINT" as const,
        sortOrder: i,
        variantId: c.row.variantId,
        productUnitId: c.row.productUnitId,
        quantity: String(c.qty),
        unitPrice: eff,
        title: `${c.row.productName} (${c.row.unitName})`,
        ...(strippedSelections?.length ? { recipeSelections: strippedSelections } : {}),
      };
    }
    const goodsPricing = resolveDraftGoodsPricing(c);
    const strippedGoodsSelections = canCarryReceptionRecipeSelections(c)
      ? stripRecipeSelectionMeta(c.recipeSelections)
      : undefined;
    return {
      lineKind: "GOODS" as const,
      sortOrder: i,
      variantId: c.row.variantId,
      productUnitId: c.row.productUnitId,
      quantity: String(c.qty),
      unitPrice: goodsPricing.unitPrice.toFixed(2),
      ...(goodsPricing.discountAmount && goodsPricing.discountAmount.gt(0)
        ? { discountAmount: goodsPricing.discountAmount.toFixed(2) }
        : {}),
      ...(goodsPricing.promotionId != null &&
      goodsPricing.promotionDiscount &&
      goodsPricing.promotionDiscount.gt(0)
        ? {
            promotionId: goodsPricing.promotionId,
            promotionDiscount: goodsPricing.promotionDiscount.toFixed(2),
          }
        : {}),
      title: `${c.row.productName} (${c.row.unitName})`,
      ...(strippedGoodsSelections?.length ? { recipeSelections: strippedGoodsSelections } : {}),
    };
  });
  return { header, lines };
}

