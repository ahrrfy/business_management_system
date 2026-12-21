import { useMemo } from "react";
import { composeCustomizationText } from "@/components/CustomizationDialog";
import { sanitizeReceptionCustomData, type CartLine } from "./cartMath";
import { ReceptionDuplicateAlert } from "./ReceptionDuplicateAlert";
import type { WorkOrderChannel } from "@shared/receptionChannel";
import type { ReceptionDuplicateInput } from "@shared/receptionDuplicateOrders";

/** Remote baskets only: connection state is handled inside the alert so offline stays visible. */
export function ReceptionCartDuplicateAlert({
  branchId,
  phone,
  customerId,
  channel,
  cart,
  total,
  draftId,
  disabled,
  hasDelivery,
  onVerify,
}: {
  branchId: number;
  phone: string;
  customerId?: number | null;
  channel: WorkOrderChannel;
  cart: CartLine[];
  total: string;
  draftId?: number;
  disabled: boolean;
  hasDelivery?: boolean;
  onVerify: () => void;
}) {
  const input = useMemo<ReceptionDuplicateInput | null>(() => {
    const hasWorkOrder = cart.some((line) => Boolean(line.custom));
    if (disabled || !cart.length || (channel === "WALK_IN" && !hasWorkOrder && !hasDelivery)) return null;
    return {
      branchId,
      phone: phone || undefined,
      customerId: customerId ?? undefined,
      channel,
      excludeDraftId: draftId,
      total,
      lines: cart.map((line) => {
        const cleanCustom = line.custom ? sanitizeReceptionCustomData(line, line.custom) : null;
        return {
          lineKind: cleanCustom
            ? "CUSTOM"
            : line.row.isPrintService
              ? "PRINT"
              : "GOODS",
          variantId: line.manualService ? null : line.row.variantId || null,
          productUnitId: line.manualService
            ? null
            : line.row.productUnitId || null,
          quantity: String(line.qty),
          title: cleanCustom?.title || line.row.productName,
          customizationText: cleanCustom
            ? composeCustomizationText(cleanCustom)
            : null,
          printSpec: cleanCustom
            ? JSON.stringify({
                ...cleanCustom,
                designImages: [],
                paymentReceiptImages: [],
              })
            : null,
        };
      }),
    };
  }, [disabled, cart, channel, branchId, phone, customerId, draftId, total, hasDelivery]);
  return (
    <ReceptionDuplicateAlert
      input={input}
      enabled={!disabled}
      onVerify={onVerify}
    />
  );
}
