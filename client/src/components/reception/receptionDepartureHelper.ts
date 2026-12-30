import type { DeliveryDepartureData } from "@/components/delivery/DeliveryDepartureOverlay";
import type { CartLine } from "@/components/reception/cartMath";
import { formatAddressWithGovernorate } from "@shared/governorates";

export interface BuildDepartureInput {
  dispatched: { consignmentNumber: string; codAmount: string };
  result: {
    workOrders: Array<{ orderNumber: string }>;
    regularSale?: { invoiceNumber: string } | null;
  };
  cart: CartLine[];
  customerName: string | null;
  receiptPhone: string;
  orderDelivery: {
    address?: string | null;
    governorate?: string | null;
    partyName?: string | null;
    fee?: string | number | null;
    feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
    recipientName?: string | null;
    recipientPhone?: string | null;
  };
  courierPhone?: string | null;
}

export function buildReceptionDepartureData(input: BuildDepartureInput): DeliveryDepartureData {
  const { dispatched, result, cart, customerName, receiptPhone, orderDelivery, courierPhone } = input;
  return {
    consignmentNumber: dispatched.consignmentNumber,
    orderNumber: result.workOrders[0]?.orderNumber ?? (result.regularSale?.invoiceNumber ?? null),
    title: result.workOrders[0] ? `طلب #${result.workOrders[0].orderNumber}` : (cart[0]?.custom?.title ?? "طلب من الاستقبال"),
    customerName: orderDelivery.recipientName?.trim() || customerName,
    customerPhone: orderDelivery.recipientPhone?.trim() || receiptPhone,
    deliveryAddress: formatAddressWithGovernorate(
      orderDelivery.governorate,
      orderDelivery.address,
    ),
    courierName: orderDelivery.partyName ?? "جهة التوصيل",
    courierPhone,
    codAmount: dispatched.codAmount,
    deliveryFee: orderDelivery.fee,
    feeCollection: orderDelivery.feeCollection,
  };
}
