/**
 * إشعارات المتجر الإلكتروني عبر WhatsApp Cloud API (الرقم 1: STORE_OPS).
 *
 * مساران فقط (واضحان ومختصران بلا تكرار، متوافقان 100% مع قوالب Meta UTILITY):
 *   1. `notifyStoreOrderReceived`: عند إرسال العميل للطلب على المتجر (الأصناف + المبلغ الإجمالي).
 *   2. `notifyStoreOrderConfirmedAndPreparing`: رسالة واحدة مدموجة عند تثبيت الطلب وبدء التجهيز.
 *
 * القاعدة الذهبية: لا يرمي أبداً؛ أي خطأ يُسجَّل warn ولا يؤثّر على عملية الطلب أو التثبيت.
 */
import { eq, sql } from "drizzle-orm";
import {
  customers,
  onlineOrderItems,
  onlineOrders,
  products,
  productVariants,
} from "../../../drizzle/schema";
import { logger } from "../../logger";
import { requireDb } from "../tx";
import { flowNotify } from "./flowNotify";
import { normalizeIraqiWhatsAppPhone } from "./phoneNormalize";

function formatIqdCompact(raw: string | number | null | undefined): string {
  const num = Number(raw ?? 0);
  if (!Number.isFinite(num)) return "0";
  return Math.round(num).toLocaleString("en-US");
}

function summarizeOrderItems(
  rows: Array<{ productName: string | null; quantity: string | number | null }>,
): string {
  if (rows.length === 0) return "طلب من المتجر الإلكتروني";
  const shown = rows.slice(0, 3).map((r) => {
    const name = (r.productName ?? "منتج").trim().slice(0, 36);
    const qty = Number(r.quantity ?? 1);
    const qtyStr = Number.isInteger(qty) ? String(qty) : qty.toFixed(1);
    return qty > 1 ? `${name} ×${qtyStr}` : name;
  });
  const extra = rows.length - shown.length;
  const text = extra > 0 ? `${shown.join("، ")} (+${extra} أصناف)` : shown.join("، ");
  return text.slice(0, 180);
}

async function loadOrderNotificationContext(orderId: number) {
  const db = requireDb();
  const order = (
    await db
      .select({
        id: onlineOrders.id,
        branchId: onlineOrders.branchId,
        customerId: onlineOrders.customerId,
        orderNumber: onlineOrders.orderNumber,
        total: onlineOrders.total,
        governorate: onlineOrders.governorate,
        deliveryPartyId: onlineOrders.deliveryPartyId,
        shippingAddress: onlineOrders.shippingAddress,
      })
      .from(onlineOrders)
      .where(eq(onlineOrders.id, orderId))
      .limit(1)
  )[0];
  if (!order || order.customerId == null) return null;

  const cust = (
    await db
      .select({
        name: customers.name,
        phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      })
      .from(customers)
      .where(eq(customers.id, Number(order.customerId)))
      .limit(1)
  )[0];
  const normalizedPhone = normalizeIraqiWhatsAppPhone(cust?.phone);
  if (!cust || !normalizedPhone) return null;

  const items = await db
    .select({
      productName: products.name,
      quantity: onlineOrderItems.quantity,
    })
    .from(onlineOrderItems)
    .leftJoin(productVariants, eq(onlineOrderItems.variantId, productVariants.id))
    .leftJoin(products, eq(productVariants.productId, products.id))
    .where(eq(onlineOrderItems.onlineOrderId, orderId));

  return {
    orderId: Number(order.id),
    branchId: Number(order.branchId),
    customerId: Number(order.customerId),
    customerName: (cust.name || "عميلنا العزيز").trim().slice(0, 60),
    phoneE164: normalizedPhone,
    orderNumber: order.orderNumber,
    totalIqd: formatIqdCompact(order.total),
    itemsSummary: summarizeOrderItems(items),
    isPickup:
      order.deliveryPartyId == null &&
      (!order.shippingAddress || order.shippingAddress.includes("استلام مباشر")),
  };
}

/**
 * إشعار استلام طلب المتجر فور إرساله من العميل (تفاصيل الأصناف + المبلغ الإجمالي).
 * قالب Meta المعتمد: `store_order_received` (4 متغيرات: اسم العميل، رقم الطلب، ملخص الأصناف، المبلغ).
 */
export async function notifyStoreOrderReceived(orderId: number): Promise<void> {
  try {
    const ctx = await loadOrderNotificationContext(orderId);
    if (!ctx) return;

    const freeWindowText = [
      `مرحباً ${ctx.customerName}، تم استلام طلبك رقم ${ctx.orderNumber} من متجر مكتبة العربية بنجاح.`,
      `التفاصيل: ${ctx.itemsSummary}`,
      `المبلغ الإجمالي: ${ctx.totalIqd} د.ع`,
      "سنقوم بمراجعة الطلب وتثبيته وإبلاغك فور بدء التجهيز.",
    ].join("\n");

    await flowNotify({
      flowKey: "flowStoreOrderReceived",
      branchId: ctx.branchId,
      channelSlot: "STORE_OPS",
      toPhoneE164: ctx.phoneE164,
      customerId: ctx.customerId,
      templateName: "store_order_received",
      bodyParams: [
        ctx.customerName,
        ctx.orderNumber,
        ctx.itemsSummary,
        ctx.totalIqd,
      ],
      freeWindowText,
      dedupeKey: `STORE_ORD_RCV:${ctx.orderId}`,
    });
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), orderId },
      "whatsapp: تعذّر إرسال إشعار استلام طلب المتجر — تُجوهل",
    );
  }
}

/**
 * الرسالة المدموجة الواحدة: تثبيت الطلب + بدء التجهيز (توفير 50% وعدم إزعاج العميل).
 * قالب Meta المعتمد: `store_order_confirmed_preparing` (4 متغيرات: اسم العميل، رقم الطلب، المبلغ، طريقة الاستلام).
 */
export async function notifyStoreOrderConfirmedAndPreparing(
  orderId: number,
): Promise<void> {
  try {
    const ctx = await loadOrderNotificationContext(orderId);
    if (!ctx) return;

    const fulfillmentLabel = ctx.isPickup
      ? "استلام مباشر من المكتبة"
      : "توصيل عبر المندوب";

    const freeWindowText = [
      `أهلاً ${ctx.customerName}، تم تثبيت طلبك رقم ${ctx.orderNumber} وبدأ فريقنا بتجهيزه الآن.`,
      `المبلغ الإجمالي: ${ctx.totalIqd} د.ع | طريقة الاستلام: ${fulfillmentLabel}`,
      "سنبلغك فور جاهزيته أو خروجه مع التوصيل.",
    ].join("\n");

    await flowNotify({
      flowKey: "flowStoreOrderConfirmed",
      branchId: ctx.branchId,
      channelSlot: "STORE_OPS",
      toPhoneE164: ctx.phoneE164,
      customerId: ctx.customerId,
      templateName: "store_order_confirmed_preparing",
      bodyParams: [
        ctx.customerName,
        ctx.orderNumber,
        ctx.totalIqd,
        fulfillmentLabel,
      ],
      freeWindowText,
      dedupeKey: `STORE_ORD_CONF:${ctx.orderId}`,
    });
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), orderId },
      "whatsapp: تعذّر إرسال رسالة التثبيت وبدء التجهيز — تُجوهل",
    );
  }
}
