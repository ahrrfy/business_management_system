/**
 * dispatchOnlineOrder — تحويل طلب متجر مؤكَّد إلى **فاتورة حقيقية** + إسناده لجهة توصيل (إرسال).
 *
 * يعيد استخدام `createSale` المُختبَر بالكامل للجزء المالي الحسّاس: فاتورة (sourceType ONLINE) +
 * **خصم مخزون** + قيد SALE + توسيع البكجات + التكلفة WAVG + idempotency. `customerId` = عميل الطلب
 * ⇒ ذمّة العميل (COD: الزبون مدين حتى يُسدّد عند الاستلام؛ يُسجَّل السداد لاحقاً فتُصفّى الذمّة).
 * السعر مُثبَّت من لقطة الطلب (`unitPriceOverride`). ثم يُسنِد الطلب لجهة التوصيل (deliveryPartyId)
 * ويضبط الحالة SHIPPED — فتظهر في شاشة المندوب (شريحة ٥).
 *
 * لا نكتب فاتورة/مخزون/دفتر يدوياً (تجنّب خطأ مالي) — كلّه عبر createSale. الاسترداد: إن نجح
 * createSale ثم فشل تحديث الطلب، order.invoiceId مربوطٌ فوراً ⇒ إعادة المحاولة تتخطّى createSale.
 */
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { asc, eq, and, sql, inArray } from "drizzle-orm";
import { customers, deliveryParties, invoiceItems, invoices, onlineOrderItems, onlineOrders, deliveryConsignments, couponReservations, productPrices, productUnits, products, productVariants, promotions } from "../../../drizzle/schema";
import { loadBundleUnitCosts } from "../bundleService";
import { resolveContractPrices } from "../contractPriceService";
import { getDb, type Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { dispatchInvoiceInTx } from "../delivery/dispatchInvoice";
import { createSaleInTx, notifySaleCustomerAfterCommit } from "../sale/create";
import { returnSale } from "../returnService";
import { loadPromotionRuleSnapshot, snapshotToEngineRules } from "../salesPromotionService";
import { withTx, type Actor } from "../tx";
import {
  loadVariantAvailability,
  lockProductUnitsForOnlineAllocation,
} from "../catalog/variantAvailability";
import { money, round2 } from "../money";
import { evaluateCartPromotions, type EvaluationItem } from "@shared/promotionEngine";
import { todayYmdBaghdad } from "../../../shared/promotionScheduling";
import { stripDocPrefix } from "@shared/documentNumber";
import { appErrorMessage } from "@shared/errors";
import { consumeReservedCoupon, lockCouponForSale, prelockCouponForOnlineDispatch, releaseCouponReservationForOnlineOrder } from "../couponService";
import { onlineOrderDispatchSnapshotTx } from "./onlineOrderTracking";
import { findFulfillmentReplayTx, recordFulfillmentMutationTx, fulfillmentError, type FulfillmentMutationContext } from "../fulfillment/core";

async function resolveOnlineOrderAllowBelowCostTx(
  tx: Tx,
  cur: {
    pricingBenefitType: string | null;
    pricingBenefitLabel: string | null;
  },
  lockedCoupon: { allowBelowCost?: boolean | null } | null,
): Promise<boolean> {
  if (lockedCoupon?.allowBelowCost) return true;
  if (cur.pricingBenefitType !== "OFFER") return false;
  const labelNames = (cur.pricingBenefitLabel ?? "")
    .split(" + ")
    .map((s) => s.trim())
    .filter(Boolean);
  const [approvedOffer] = await tx
    .select({ id: promotions.id })
    .from(promotions)
    .where(
      and(
        eq(promotions.allowBelowCost, true),
        labelNames.length > 0
          ? inArray(promotions.name, labelNames)
          : eq(promotions.isActive, true),
      ),
    )
    .limit(1);
  return Boolean(approvedOffer);
}

async function attributeOnlineOrderInvoicePromotionsTx(
  tx: Tx,
  opts: {
    cur: {
      customerId: number;
      pricingBenefitType: string | null;
      pricingBenefitLabel: string | null;
      createdAt: Date | string;
      deliveryFree: boolean | null;
      freeShippingPromotionId: number | null;
    };
    branchId: number;
    saleId: number;
    items: ReadonlyArray<{
      variantId: number;
      productUnitId: number | null;
      quantity: string | number;
      unitPrice: string | number;
      total: string | number;
      customizationSnapshot?: { unitPriceDelta?: string | number } | null;
    }>;
    lockedCoupon: { promotionId: number } | null;
    includeFreeShippingFallback: boolean;
  },
): Promise<void> {
  const { cur, branchId, saleId, items, lockedCoupon, includeFreeShippingFallback } = opts;
  if (cur.pricingBenefitType !== "OFFER" && !(cur.pricingBenefitType === "COUPON" && lockedCoupon)) {
    return;
  }
  const createdInvItems = await tx
    .select({
      id: invoiceItems.id,
      productUnitId: invoiceItems.productUnitId,
      quantity: invoiceItems.quantity,
      total: invoiceItems.total,
    })
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, saleId))
    .orderBy(asc(invoiceItems.id));
  const unitIds = Array.from(new Set(items.map((it) => Number(it.productUnitId))));
  const unitMetaRows =
    unitIds.length > 0
      ? await tx
          .select({
            unitId: productUnits.id,
            isBaseUnit: productUnits.isBaseUnit,
            variantId: productVariants.id,
            productId: products.id,
            categoryId: products.categoryId,
            isBundle: products.isBundle,
            isService: products.isService,
            retailPrice: productPrices.price,
          })
          .from(productUnits)
          .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
          .innerJoin(products, eq(productVariants.productId, products.id))
          .leftJoin(
            productPrices,
            and(
              eq(productPrices.productUnitId, productUnits.id),
              eq(productPrices.priceTier, "RETAIL"),
            ),
          )
          .where(inArray(productUnits.id, unitIds))
      : [];
  const metaByUnitId = new Map(unitMetaRows.map((r) => [Number(r.unitId), r]));
  const contractPrices = await resolveContractPrices(tx, Number(cur.customerId), unitIds);
  const consumedInvItemIds = new Set<number>();
  const linePricing = items.map((it, idx) => {
    const uid = Number(it.productUnitId);
    const itemQtyD = money(it.quantity);
    const actualLineTotal = round2(money(it.total));
    const matchedInvItem =
      createdInvItems.find(
        (inv) =>
          !consumedInvItemIds.has(Number(inv.id)) &&
          Number(inv.productUnitId) === uid &&
          money(inv.quantity).eq(itemQtyD) &&
          round2(money(inv.total)).eq(actualLineTotal),
      ) ??
      createdInvItems.find(
        (inv) =>
          !consumedInvItemIds.has(Number(inv.id)) &&
          Number(inv.productUnitId) === uid &&
          money(inv.quantity).eq(itemQtyD),
      ) ??
      createdInvItems.find(
        (inv) =>
          !consumedInvItemIds.has(Number(inv.id)) &&
          Number(inv.productUnitId) === uid,
      );
    if (matchedInvItem) {
      consumedInvItemIds.add(Number(matchedInvItem.id));
    }
    const meta = metaByUnitId.get(uid);
    const contractStr = contractPrices.get(uid);
    const hasContractPrice = contractStr != null;
    const baseRetail = round2(money(contractStr ?? meta?.retailPrice ?? it.unitPrice));
    const custDelta = round2(money(it.customizationSnapshot?.unitPriceDelta ?? 0));
    const retailWithCust = round2(baseRetail.plus(custDelta));
    const retailLineGross = round2(retailWithCust.times(itemQtyD));
    const realizedDisc = Decimal.max(money(0), round2(retailLineGross.minus(actualLineTotal)));
    return {
      idx,
      item: it,
      invItem: matchedInvItem,
      meta,
      hasContractPrice,
      baseRetail,
      retailLineGross,
      realizedDisc,
    };
  });

  if (cur.pricingBenefitType === "COUPON" && lockedCoupon) {
    for (const lp of linePricing) {
      if (!lp.invItem || !lp.realizedDisc.gt(0)) continue;
      await tx
        .update(invoiceItems)
        .set({
          promotionId: lockedCoupon.promotionId,
          promotionDiscount: lp.realizedDisc.toFixed(2),
        })
        .where(eq(invoiceItems.id, lp.invItem.id));
    }
    return;
  }

  const orderYmd = todayYmdBaghdad(cur.createdAt);
  const autoSnapshot = await loadPromotionRuleSnapshot(tx, {
    branchId,
    customerTier: "RETAIL",
    todayYmd: orderYmd,
    includeStoreManaged: true,
    evaluationChannel: "STORE",
    requiredApplicationMode: "AUTO",
  });
  const retailSubtotal = round2(
    linePricing.reduce((sum, lp) => sum.plus(lp.retailLineGross), money(0)),
  );
  const engineItems: EvaluationItem[] = linePricing.map((lp) => ({
    lineKey: String(lp.idx),
    productId: Number(lp.meta?.productId ?? 0),
    variantId: Number(lp.item.variantId),
    productUnitId: Number(lp.item.productUnitId),
    categoryId: lp.meta?.categoryId == null ? null : Number(lp.meta.categoryId),
    unitPrice: lp.baseRetail.toFixed(2),
    quantity: String(lp.item.quantity),
    isBaseUnit: lp.meta?.isBaseUnit !== false,
    isBundle: Boolean(lp.meta?.isBundle),
    isService: Boolean(lp.meta?.isService),
    hasContractPrice: lp.hasContractPrice,
  }));
  const autoEngineRules = snapshotToEngineRules(autoSnapshot)
    .filter(
      (r) =>
        !r.minOrderSpend ||
        money(r.minOrderSpend).lte(0) ||
        retailSubtotal.gte(money(r.minOrderSpend)),
    )
    .map((r) => ({ ...r, minOrderSpend: "0.00" }));
  const autoEval = evaluateCartPromotions(engineItems, autoEngineRules, {
    branchId,
    customerTier: "RETAIL",
    channel: "STORE",
    todayYmd: orderYmd,
  });
  let fallbackPromoId: number | null = null;
  let fallbackFreeShipPromoId: number | null = null;
  if (cur.pricingBenefitLabel) {
    const labelNames = cur.pricingBenefitLabel
      .split(" + ")
      .map((s) => s.trim())
      .filter(Boolean);
    if (labelNames.length > 0) {
      const matchedPromos = await tx
        .select({
          id: promotions.id,
          type: promotions.type,
          freeShipping: promotions.freeShipping,
        })
        .from(promotions)
        .where(inArray(promotions.name, labelNames));
      const merchPromo = matchedPromos.find((p) => p.type !== "FREE_SHIPPING") ?? matchedPromos[0];
      const shipPromo = matchedPromos.find((p) => p.type === "FREE_SHIPPING" || p.freeShipping);
      if (merchPromo) fallbackPromoId = Number(merchPromo.id);
      if (shipPromo) fallbackFreeShipPromoId = Number(shipPromo.id);
    }
  }
  for (const lp of linePricing) {
    if (!lp.invItem) continue;
    const alloc = autoEval.lineAllocations.get(String(lp.idx));
    const resolvedPromoId =
      (alloc && alloc.discountAmount.gt(0) ? alloc.promotionId : null) ?? fallbackPromoId;
    if (resolvedPromoId != null && lp.realizedDisc.gt(0)) {
      await tx
        .update(invoiceItems)
        .set({
          promotionId: resolvedPromoId,
          promotionDiscount: lp.realizedDisc.toFixed(2),
        })
        .where(eq(invoiceItems.id, lp.invItem.id));
    }
  }
  if (includeFreeShippingFallback && cur.deliveryFree === true && cur.freeShippingPromotionId == null) {
    const resolvedShipPromoId =
      autoEval.freeShippingPromotion?.promotionId ?? fallbackFreeShipPromoId;
    if (resolvedShipPromoId != null) {
      await tx
        .update(invoices)
        .set({ freeShippingPromotionId: resolvedShipPromoId })
        .where(eq(invoices.id, saleId));
    }
  }
}

export interface DispatchOnlineOrderInput {
  onlineOrderId: number;
  partyId: number;
  externalTrackingRef?: string | null;
  deliveryAddress?: string | null;
  notes?: string | null;
  assignedUserId?: number | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryFee?: string | null;
  expectedOrderSnapshot?: string;
  workflowMutation?: FulfillmentMutationContext;
}

export interface DispatchOnlineOrderResult {
  orderId: number;
  invoiceId: number;
  invoiceNumber: string;
  consignmentId?: number;
  consignmentNumber?: string;
  partyId: number;
  total: string;
  alreadyDispatched?: boolean;
}

/**
 * عكسٌ ذرّي idempotent لفاتورةٍ صدرت عن إرسال طلبٍ ثمّ وجب إلغاؤه (إعادة مخزون + عكس بيع + تصفير
 * ذمّة + عكس أجرة الشحن). يُستعمَل في مسارين: المطالبة الذرّية إن أُلغي أثناء الإرسال، واسترداد
 * اليتيم عند إعادة المحاولة بعد فشلٍ عابر/انهيار (مراجعة عدائية ١٢/٧). المفتاح
 * `dispatch-cancelled:<orderId>` يجعله آمناً للتكرار (returnSale idempotent على نفس المفتاح).
 */
async function reverseDispatchedInvoice(invoiceId: number, orderId: number, branchId: number, actor: Actor): Promise<void> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const invItems = await db
    .select({ id: invoiceItems.id, baseQuantity: invoiceItems.baseQuantity, returnedBaseQuantity: invoiceItems.returnedBaseQuantity })
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, invoiceId));
  const lines = invItems
    .map((i) => ({ invoiceItemId: Number(i.id), baseQuantity: Number(i.baseQuantity) - Number(i.returnedBaseQuantity ?? 0) }))
    .filter((l) => l.baseQuantity > 0);
  if (lines.length > 0) {
    await returnSale({ invoiceId, lines, refund: null, restock: true, clientRequestId: `dispatch-cancelled:${orderId}` }, { userId: actor.userId, branchId, role: actor.role });
  }
}

export async function dispatchOnlineOrder(input: DispatchOnlineOrderInput, actor: Actor): Promise<DispatchOnlineOrderResult> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const order = (await db.select().from(onlineOrders).where(eq(onlineOrders.id, input.onlineOrderId)).limit(1))[0];
  if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "الطلب غير موجود" });

  // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران (owner مُطبَّع ⇒ admin)؛ المدير
  // مقيَّدٌ بفرعه — يسري على فحص فرع الطلب وفرع جهة التوصيل أدناه معاً.
  const elevated = actor.role === "admin";
  if (!elevated && Number(order.branchId) !== actor.branchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الطلب يخصّ فرعاً آخر" });
  }
  if (order.status === "CANCELLED") {
    // استرداد اليتيم (مراجعة عدائية ١٢/٧): لو أُلغي الطلب أثناء إرسالٍ سابق ففشل عكسُ فاتورته بعد ربطها
    // (deadlock عابر أو انهيار العملية بين الربط والعكس)، تبقى فاتورة حيّة على طلبٍ مُلغى (مخزون مخصوم
    // + ذمّة منتفخة + بيع مُعترَف به). أعِد العكس idempotently هنا بدل الرفض الأعمى الذي كان يمنع أيّ
    // تعافٍ ⇒ إعادة المحاولة (راوتر/يدوي) تُشفي اليتيم. لا فاتورة حيّة ⇒ رفضٌ عاديّ.
    if (order.invoiceId) {
      const inv = (await db.select({ s: invoices.status }).from(invoices).where(eq(invoices.id, Number(order.invoiceId))).limit(1))[0];
      if (inv && inv.s !== "CANCELLED" && inv.s !== "RETURNED") {
        await reverseDispatchedInvoice(Number(order.invoiceId), order.id, Number(order.branchId), actor);
        throw new TRPCError({ code: "CONFLICT", message: "أُلغي الطلب أثناء الإرسال — أُعيدت البضاعة للمخزون ولم يُرسَل" });
      }
    }
    throw new TRPCError({ code: "BAD_REQUEST", message: "الطلب ملغى" });
  }

  const branchId = Number(order.branchId);
  let notifyInput: Parameters<typeof notifySaleCustomerAfterCommit>[0] | null = null;
  let notifyResult: Parameters<typeof notifySaleCustomerAfterCommit>[1] | null = null;
  const claim = await withTx(async (tx) => {
    // بروتوكول الأقفال العالمي نفسه في createOnlineOrder:
    // customer → coupon/program (إن وجد) → productUnit → variant/branchStock → onlineOrder/items.
    // قفل القسيمة المبكر لترتيب الأقفال فقط؛ الفحص المالي الكامل يبقى بعد قفل الطلب الحالي.
    const expectedCustomerId = order.customerId == null ? null : Number(order.customerId);
    if (expectedCustomerId != null) {
      const customer = (
        await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, expectedCustomerId)).for("update").limit(1)
      )[0];
      if (!customer) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "عميل الطلب غير موجود" });
    }
    if (order.couponCode) await prelockCouponForOnlineDispatch(tx, order.couponCode);
    const allocationItems = await tx
      .select({
        variantId: onlineOrderItems.variantId,
        productUnitId: onlineOrderItems.productUnitId,
      })
      .from(onlineOrderItems)
      .where(eq(onlineOrderItems.onlineOrderId, order.id));
    const lockedUnits = await lockProductUnitsForOnlineAllocation(
      tx,
      allocationItems
        .map((item) => item.productUnitId == null ? 0 : Number(item.productUnitId))
        .filter((id) => id > 0),
    );
    const factorByUnit = new Map(lockedUnits.map((unit) => [unit.id, unit.conversionFactor]));
    if (allocationItems.length) {
      await loadVariantAvailability(
        tx,
        branchId,
        allocationItems.map((item) => Number(item.variantId)),
        { lock: true, excludeOnlineOrderId: Number(order.id) },
      );
    }
    const cur = (await tx.select().from(onlineOrders).where(eq(onlineOrders.id, order.id)).for("update").limit(1))[0];
    if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "الطلب غير موجود" });
    if ((cur.customerId == null ? null : Number(cur.customerId)) !== expectedCustomerId) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّر عميل الطلب أثناء الإرسال — أعد المحاولة" });
    }
    if (input.workflowMutation) {
      const replay = await findFulfillmentReplayTx(tx, input.workflowMutation);
      if (replay) {
        const [parcel] = await tx.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, replay)).limit(1);
        const [invoice] = parcel?.invoiceId ? await tx.select().from(invoices).where(eq(invoices.id, parcel.invoiceId)).limit(1) : [];
        if (!parcel || !invoice || cur.invoiceId !== invoice.id) throw fulfillmentError("تعذر استعادة إرسالية الطلب المرتبطة", "CONFLICT");
        return { cancelled: false as const, result: {
          orderId: cur.id, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber,
          consignmentId: parcel.id, consignmentNumber: parcel.consignmentNumber,
          partyId: parcel.partyId, total: invoice.total, alreadyDispatched: true,
        } };
      }
    }
    if (input.expectedOrderSnapshot != null && input.expectedOrderSnapshot !== await onlineOrderDispatchSnapshotTx(tx, cur, true)) {
      throw fulfillmentError("تغير طلب المتجر منذ المعاينة؛ حدّث البنود والعنوان قبل الإرسال", "CONFLICT");
    }
    const waivedShippingD = round2(money(cur.deliveryWaivedAmount ?? "0"));
    const customerShippingD = round2(money(cur.shippingCost ?? "0"));
    const hasPartialShippingDiscount = cur.deliveryFree !== true && waivedShippingD.gt(0);
    const deliveryFee = cur.deliveryFree === true
      ? waivedShippingD.toFixed(2)
      : hasPartialShippingDiscount
        ? round2(customerShippingD.plus(waivedShippingD)).toFixed(2)
        : customerShippingD.toFixed(2);
    const dispatchFeeCollection: "SHOP" | "COURIER" =
      cur.deliveryFree === true || hasPartialShippingDiscount ? "SHOP" : "COURIER";
    if (input.deliveryFee != null && !money(input.deliveryFee).eq(deliveryFee)) {
      throw fulfillmentError("أجرة طلب المتجر محفوظة على الطلب؛ حدّث المعاينة قبل الإرسال", "CONFLICT");
    }
    if (cur.status === "CANCELLED") return { cancelled: true as const, invoiceId: cur.invoiceId != null ? Number(cur.invoiceId) : null };
    if ((cur.status === "SHIPPED" || cur.status === "DELIVERED") && cur.invoiceId) {
      // Read a candidate only: locking here would invert courier's parcel -> order lock order.
      // dispatchInvoiceInTx locks and revalidates the parcel before any reactivation.
      const previousAssignment = (await tx.select().from(deliveryConsignments)
        .where(eq(deliveryConsignments.invoiceId, Number(cur.invoiceId))).limit(1))[0];
      const cancelledAssignment = cur.status === "SHIPPED" && previousAssignment?.status === "CANCELLED"
        && previousAssignment.parcelStatus === "CANCELLED" && previousAssignment.moneyStatus === "CANCELLED"
        && money(previousAssignment.collectedAmount).isZero() && previousAssignment.remittanceId == null;
      // Old cancellation paths left the header SHIPPED. A guarded re-dispatch must reactivate
      // its actual cancelled parcel instead of falsely reporting alreadyDispatched forever.
      if (!cancelledAssignment) {
      const inv = (await tx.select({ n: invoices.invoiceNumber, t: invoices.total }).from(invoices).where(eq(invoices.id, Number(cur.invoiceId))).limit(1))[0];
      return {
        cancelled: false as const,
        result: { orderId: Number(cur.id), invoiceId: Number(cur.invoiceId), invoiceNumber: inv?.n ?? "", partyId: Number(cur.deliveryPartyId), consignmentId: previousAssignment?.id, consignmentNumber: previousAssignment?.consignmentNumber, total: String(inv?.t ?? "0"), alreadyDispatched: true },
      };
      }
    }
    if (!cur.invoiceId && cur.status !== "CONFIRMED" && cur.status !== "PROCESSING") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "ثبّت الطلب أولاً قبل الإرسال" });
    }

    let invoiceId: number;
    let invoiceNumber: string;
    let total: string;
    if (cur.invoiceId) {
      invoiceId = Number(cur.invoiceId);
      const inv = (await tx.select({ n: invoices.invoiceNumber, t: invoices.total }).from(invoices).where(eq(invoices.id, invoiceId)).limit(1))[0];
      if (!inv) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "فاتورة الطلب المرتبطة غير موجودة" });
      invoiceNumber = inv.n;
      total = String(inv.t);
    } else {
      if (!cur.customerId) throw new TRPCError({ code: "BAD_REQUEST", message: "الطلب بلا عميل — تعذّر إصدار الفاتورة" });
      const items = await tx.select().from(onlineOrderItems).where(eq(onlineOrderItems.onlineOrderId, cur.id));
      if (!items.length) throw new TRPCError({ code: "BAD_REQUEST", message: "لا بنود في الطلب" });
      if (items.some((it) => it.productUnitId == null)) throw new TRPCError({ code: "BAD_REQUEST", message: "بند بلا وحدة — لا يمكن الإصدار" });
      if (items.some((item) => {
        const factor = factorByUnit.get(Number(item.productUnitId));
        return factor == null || !money(item.quantity).times(factor).eq(Number(item.baseQuantity));
      })) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "تغيّر معامل وحدة بعد تثبيت الطلب — ألغِ الطلب أو أعد إنشاءه بالسلة الحالية",
        });
      }
      const lockedCoupon = cur.couponCode
        ? await lockCouponForSale(tx, {
            code: cur.couponCode,
            branchId,
            customerId: Number(cur.customerId),
            todayYmd: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10),
            reservationOnlineOrderId: Number(cur.id),
          })
        : null;
      const allowBelowCostApproved = await resolveOnlineOrderAllowBelowCostTx(
        tx,
        cur,
        lockedCoupon,
      );
      const variantIds = Array.from(new Set(items.map((it) => Number(it.variantId))));
      const variantCostRows = variantIds.length > 0
        ? await tx
            .select({
              variantId: productVariants.id,
              costPrice: productVariants.costPrice,
              isBundle: products.isBundle,
            })
            .from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id))
            .where(inArray(productVariants.id, variantIds))
        : [];
      const bundleVarIds = variantCostRows.filter((r) => Boolean(r.isBundle)).map((r) => Number(r.variantId));
      const bundleCosts = bundleVarIds.length > 0 ? await loadBundleUnitCosts(tx, bundleVarIds) : new Map<number, string>();
      const baseCostByVariant = new Map<number, Decimal>();
      for (const r of variantCostRows) {
        const vid = Number(r.variantId);
        const costStr = Boolean(r.isBundle) && bundleCosts.has(vid) ? bundleCosts.get(vid)! : String(r.costPrice ?? "0");
        baseCostByVariant.set(vid, money(costStr));
      }
      const dispatchUnitIds = Array.from(new Set(items.map((it) => Number(it.productUnitId))));
      const dispatchRetailRows = dispatchUnitIds.length > 0
        ? await tx
            .select({
              unitId: productPrices.productUnitId,
              price: productPrices.price,
            })
            .from(productPrices)
            .where(
              and(
                inArray(productPrices.productUnitId, dispatchUnitIds),
                eq(productPrices.priceTier, "RETAIL"),
              ),
            )
        : [];
      const retailPriceByUnit = new Map(
        dispatchRetailRows.map((r) => [Number(r.unitId), money(r.price)]),
      );
      const anyLineBelowCost = items.some((it) => {
        const baseCost = baseCostByVariant.get(Number(it.variantId)) ?? money(0);
        if (baseCost.lte(0)) return false;
        const lineCostFloor = round2(baseCost.times(Number(it.baseQuantity)));
        const actualTotal = round2(money(it.total));
        if (!actualTotal.lt(lineCostFloor)) return false;
        const catalogRetail = retailPriceByUnit.get(Number(it.productUnitId));
        if (
          catalogRetail &&
          actualTotal.gte(round2(catalogRetail.times(money(it.quantity))))
        ) {
          return false;
        }
        return true;
      });
      const effectivePriceOverrideApproved =
        canCrossBranches(actor) || allowBelowCostApproved || !anyLineBelowCost;
      const saleInput = {
        branchId,
        customerId: Number(cur.customerId),
        sourceType: "ONLINE" as const,
        priceTier: "RETAIL" as const,
        trackingNumber: stripDocPrefix(cur.orderNumber),
        lines: items.map((it) => {
          const qty = money(it.quantity);
          const targetTotal = money(it.total).toDecimalPlaces(2);
          let uPrice = money(it.unitPrice).toDecimalPlaces(2);
          let gross = uPrice.times(qty).toDecimalPlaces(2);
          if (qty.gt(0) && gross.lt(targetTotal)) {
            uPrice = targetTotal.dividedBy(qty).toDecimalPlaces(2, Decimal.ROUND_CEIL);
            gross = uPrice.times(qty).toDecimalPlaces(2);
          }
          const roundingDiff = gross.gt(targetTotal)
            ? gross.minus(targetTotal).toDecimalPlaces(2)
            : money(0);
          return {
            variantId: Number(it.variantId),
            productUnitId: Number(it.productUnitId),
            quantity: String(it.quantity),
            unitPriceOverride: uPrice.toFixed(2),
            ...(roundingDiff.gt(0) ? { discountAmount: roundingDiff.toFixed(2) } : {}),
          };
        }),
        notes: `طلب متجر ${cur.orderNumber}`,
        clientRequestId: `online-dispatch:${cur.id}`,
        priceOverrideApproved: effectivePriceOverrideApproved,
        creditApproved: false,
        // إفصاح + معالجة خصم الشحن الجزئي: عند التوصيل المجاني أو خصم الشحن الجزئي تتحمل المكتبة
        // الحصة الموهوبة ويُدرج سهم الزبون من الشحن في الفاتورة ليطابق إجمالي الباب ويدفع المندوب الأجرة الكاملة.
        ...(hasPartialShippingDiscount && customerShippingD.gt(0)
          ? { deliveryFee: customerShippingD.toFixed(2) }
          : {}),
        deliveryFree: cur.deliveryFree === true,
        deliveryWaivedAmount:
          cur.deliveryFree === true || hasPartialShippingDiscount
            ? waivedShippingD.toFixed(2)
            : null,
        freeShippingPromotionId:
          (cur.deliveryFree === true || hasPartialShippingDiscount) && cur.freeShippingPromotionId != null
            ? Number(cur.freeShippingPromotionId)
            : null,
        // طلب المتجر نقدي عند الاستلام بطبيعته: الزبون الجديد يُنشأ بحد ائتمان صفري
        // (نقدي فقط)، لذلك لا يجوز تمرير الفاتورة المؤقتة إلى بوابة الائتمان كبيع آجل.
        // يبقى المبلغ ذمّة تشغيلية حتى تحصيل المندوب، وتُصفّى ذرياً عند التسليم.
        paymentMode: "COD" as const,
        codDispatchPending: true,
        onlineOrderAllocationId: Number(cur.id),
        // إسناد البيع للموظف الذي جهز الطلب ليحصل على العمولة وحافز سرعة التجهيز المقطوع
        attributeToUserId: cur.preparedByUserId
          ? Number(cur.preparedByUserId)
          : cur.claimedByUserId
            ? Number(cur.claimedByUserId)
            : undefined,
        salesRepId: cur.preparedByUserId
          ? Number(cur.preparedByUserId)
          : cur.claimedByUserId
            ? Number(cur.claimedByUserId)
            : undefined,
        attribution: (cur.preparedByUserId || cur.claimedByUserId)
          ? {
              repId: Number(cur.preparedByUserId ?? cur.claimedByUserId),
              role: "FULFILLER" as const,
              mode: "DIRECT" as const,
            }
          : undefined,
      };
      const sale = await createSaleInTx(tx, saleInput, actor);
      await attributeOnlineOrderInvoicePromotionsTx(tx, {
        cur,
        branchId,
        saleId: sale.invoiceId,
        items,
        lockedCoupon,
        includeFreeShippingFallback: true,
      });
      if (lockedCoupon) {
        let discountAmount = "0.00";
        if (money(cur.couponDiscount).gt(0)) {
          discountAmount = String(cur.couponDiscount);
        } else {
          const res = (
            await tx
              .select({ discountAmount: couponReservations.discountAmount })
              .from(couponReservations)
              .where(
                and(
                  eq(couponReservations.onlineOrderId, cur.id),
                  eq(couponReservations.status, "ACTIVE"),
                ),
              )
              .limit(1)
          )[0];
          discountAmount = res?.discountAmount ? String(res.discountAmount) : "0.00";
        }

        if (money(discountAmount).gt(0)) {
          const onlineNetSales = round2(
            items.reduce((sum, it) => sum.plus(money(it.total)), money(0)),
          );
          await consumeReservedCoupon(tx, lockedCoupon, {
            onlineOrderId: Number(cur.id),
            invoiceId: sale.invoiceId,
            customerId: Number(cur.customerId),
            branchId,
            discountAmount,
            netSales: onlineNetSales.toFixed(2),
            userId: actor.userId,
          });
        }
      }
      invoiceId = sale.invoiceId;
      invoiceNumber = sale.invoiceNumber;
      total = sale.total;
      await tx.update(onlineOrders).set({ invoiceId }).where(eq(onlineOrders.id, cur.id));
      notifyInput = saleInput;
      notifyResult = sale;
    }

    const historicalDispatches = (await tx.select({ count: sql<number>`count(*)` }).from(deliveryConsignments).where(and(eq(deliveryConsignments.sourceType, "ONLINE_ORDER"), eq(deliveryConsignments.sourceId, cur.id))))[0]?.count ?? 0;
    const cancellationVersion = (await tx.select({ id: sql<number>`COALESCE((SELECT MAX(de.id) FROM deliveryEvents de
      INNER JOIN deliveryConsignments dc ON dc.id = de.consignmentId
      WHERE dc.invoiceId = ${invoiceId} AND de.eventType IN ('ASSIGNMENT_CANCELLED', 'RETURNED')), 0)` }).from(onlineOrders)
      .where(eq(onlineOrders.id, cur.id)).limit(1))[0]?.id ?? 0;
    const dispatchRes = await dispatchInvoiceInTx(tx, {
      invoiceId,
      partyId: input.partyId,
      assignedUserId: input.assignedUserId,
      recipientName: input.recipientName,
      recipientPhone: input.recipientPhone,
      // الشحن المجاني أو المدعوم جزئياً = المندوب يستحق الأجرة الكاملة على المكتبة (SHOP)
      // مع تحصيل سهم الزبون ضمن إجمالي الفاتورة؛ وغير المدعوم يبقى تمريراً مباشراً (COURIER).
      deliveryFee,
      feeCollection: dispatchFeeCollection,
      deliveryAddress: input.deliveryAddress ?? cur.shippingAddress ?? null,
      notes: input.notes ?? null,
      governorate: cur.governorate ?? null,
      latitude: cur.latitude ?? null,
      longitude: cur.longitude ?? null,
      onlineOrderId: Number(cur.id),
      clientRequestId: `online-parcel:${cur.id}-v${historicalDispatches + 1}${cancellationVersion ? `-c${cancellationVersion}` : ""}`,
      externalTrackingRef: input.externalTrackingRef ?? null,
    }, actor);
    await tx.update(onlineOrders).set({
      deliveryPartyId: input.partyId,
      status: "SHIPPED",
      ...(input.deliveryAddress?.trim() ? { shippingAddress: input.deliveryAddress.trim() } : {}),
    }).where(eq(onlineOrders.id, cur.id));
    if (input.workflowMutation) await recordFulfillmentMutationTx(tx, input.workflowMutation, dispatchRes.consignmentId);
    return {
      cancelled: false as const,
      result: {
        orderId: Number(cur.id),
        invoiceId,
        invoiceNumber,
        consignmentId: dispatchRes.consignmentId,
        consignmentNumber: dispatchRes.consignmentNumber,
        partyId: input.partyId,
        total,
      },
    };
  });

  if (claim.cancelled) {
    if (claim.invoiceId) await reverseDispatchedInvoice(claim.invoiceId, order.id, branchId, actor);
    throw new TRPCError({ code: "CONFLICT", message: "أُلغي الطلب أثناء الإرسال — لم يُرسَل" });
  }
  if (notifyInput && notifyResult) {
    try { await notifySaleCustomerAfterCommit(notifyInput, notifyResult); } catch { /* post-commit notification is best effort */ }
  }
  return claim.result;
}

export interface CompleteOnlineOrderCounterPickupInput {
  onlineOrderId: number;
  paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "CREDIT";
  shiftId?: number | null;
  referenceNumber?: string | null;
  notes?: string | null;
}

export interface CompleteOnlineOrderCounterPickupResult {
  orderId: number;
  invoiceId: number;
  invoiceNumber: string;
  total: string;
  status: "DELIVERED";
}

/**
 * تحويل طلب متجر مؤكد أو قيد التجهيز إلى فاتورة استلام حضوري مباشر من الكاونتر (بدون مندوب توصيل)
 * وإقفاله كمُسلّم ذرياً داخل معاملة واحدة مع خصم المخزون وتحصيل القيمة أو إثبات الآجل وفق حد الائتمان.
 */
export async function completeOnlineOrderCounterPickup(
  input: CompleteOnlineOrderCounterPickupInput,
  actor: Actor,
): Promise<CompleteOnlineOrderCounterPickupResult> {
  const db = getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير متاحة",
    });
  }

  const order = (
    await db
      .select()
      .from(onlineOrders)
      .where(eq(onlineOrders.id, input.onlineOrderId))
      .limit(1)
  )[0];
  if (!order) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الطلب غير موجود",
        why: `لم يُعثر على طلب المتجر رقم #${input.onlineOrderId}`,
        doThis: "حدّث قائمة طلبات المتجر وتحقق من رقم الطلب",
      }),
    });
  }
  const elevated = canCrossBranches(actor);
  if (!elevated && Number(order.branchId) !== actor.branchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يمكنك إنهاء طلب يخص فرعاً آخر",
        why: "الطلب يتبع فرعاً مختلفاً عن فرع حسابك",
        doThis: "تبدّل إلى فرع الطلب أو اطلب من موظف الفرع المختص إنهاءه",
      }),
    });
  }

  const branchId = Number(order.branchId);
  let notifyInput: Parameters<typeof notifySaleCustomerAfterCommit>[0] | null = null;
  let notifyResult: Parameters<typeof notifySaleCustomerAfterCommit>[1] | null = null;

  const outcome = await withTx(async (tx) => {
    const expectedCustomerId = order.customerId == null ? null : Number(order.customerId);
    if (expectedCustomerId != null) {
      const customer = (
        await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, expectedCustomerId))
          .for("update")
          .limit(1)
      )[0];
      if (!customer) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "عميل الطلب غير موجود",
            why: "لا يمكن إصدار فاتورة استلام حضوري بدون عميل مرتبط بالطلب",
            doThis: "حدّث بيانات العميل على الطلب أولاً ثم أعد المحاولة",
          }),
        });
      }
    }
    if (order.couponCode) await prelockCouponForOnlineDispatch(tx, order.couponCode);
    const allocationItems = await tx
      .select({
        variantId: onlineOrderItems.variantId,
        productUnitId: onlineOrderItems.productUnitId,
      })
      .from(onlineOrderItems)
      .where(eq(onlineOrderItems.onlineOrderId, order.id));
    const lockedUnits = await lockProductUnitsForOnlineAllocation(
      tx,
      allocationItems
        .map((item) => (item.productUnitId == null ? 0 : Number(item.productUnitId)))
        .filter((id) => id > 0),
    );
    const factorByUnit = new Map(lockedUnits.map((unit) => [unit.id, unit.conversionFactor]));
    if (allocationItems.length) {
      await loadVariantAvailability(
        tx,
        branchId,
        allocationItems.map((item) => Number(item.variantId)),
        { lock: true, excludeOnlineOrderId: Number(order.id) },
      );
    }

    const cur = (
      await tx
        .select()
        .from(onlineOrders)
        .where(eq(onlineOrders.id, order.id))
        .for("update")
        .limit(1)
    )[0];
    if (!cur) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الطلب غير موجود",
          why: "لم يعد الطلب موجوداً عند محاولة إغلاقه",
          doThis: "حدّث قائمة طلبات المتجر",
        }),
      });
    }
    if (
      Number(cur.branchId) !== branchId ||
      (cur.customerId == null ? null : Number(cur.customerId)) !== expectedCustomerId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت بيانات الطلب أثناء التحضير للاستلام الحضوري",
          why: "فرع الطلب أو العميل المرتبط تغيّر قبل إتمام إصدار الفاتورة",
          doThis: "حدّث صفحة طلبات المتجر ثم أعد تنفيذ الاستلام الحضوري",
        }),
      });
    }
    if (cur.status === "DELIVERED" && cur.invoiceId != null) {
      const inv = (
        await tx
          .select({ n: invoices.invoiceNumber, t: invoices.total })
          .from(invoices)
          .where(eq(invoices.id, Number(cur.invoiceId)))
          .limit(1)
      )[0];
      return {
        orderId: Number(cur.id),
        invoiceId: Number(cur.invoiceId),
        invoiceNumber: inv?.n ?? "",
        total: String(inv?.t ?? cur.total),
        status: "DELIVERED" as const,
      };
    }
    if (cur.status !== "CONFIRMED" && cur.status !== "PROCESSING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إغلاق الطلب كاستلام حضوري",
          why: `الحالة الحالية للطلب (${cur.status}) لا تسمح بالاستلام المباشر من الكاونتر`,
          doThis: "ثبّت الطلب أو انقله إلى قيد التجهيز أولاً قبل إصدار فاتورة الاستلام الحضوري",
        }),
      });
    }
    if (cur.deliveryPartyId != null || cur.invoiceId != null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الطلب مسند بالفعل إلى توصيل أو فاتورة قائمة",
          why: "لا يمكن إصدار فاتورة استلام حضوري جديدة لطلب له فاتورة أو إرسالية توصيل مرتبطة",
          doThis: "أكمل التحصيل على الفاتورة المرتبطة أو ألغِ الإسناد أولاً",
        }),
      });
    }
    if (!cur.customerId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الطلب بلا عميل مرتبط",
          why: "يتطلب إصدار الفاتورة وجود عميل مسجّل على الطلب",
          doThis: "اربط الطلب بعميل من نموذج تعديل الطلب ثم أعد المحاولة",
        }),
      });
    }
    const items = await tx
      .select()
      .from(onlineOrderItems)
      .where(eq(onlineOrderItems.onlineOrderId, cur.id));
    if (!items.length || items.some((it) => it.productUnitId == null)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "بنود الطلب غير مكتملة لإصدار الفاتورة",
          why: "لا توجد بنود صالحة أو يوجد بند بدون وحدة محددة",
          doThis: "راجع بنود الطلب وحدّثها قبل التسليم الحضوري",
        }),
      });
    }
    if (
      items.some((item) => {
        const factor = factorByUnit.get(Number(item.productUnitId));
        return factor == null || !money(item.quantity).times(factor).eq(Number(item.baseQuantity));
      })
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تغيّر معامل وحدة بعد تثبيت الطلب",
          why: "أحد أصناف الطلب تغيّرت وحدته الأساسية عن وقت الحجز",
          doThis: "حدّث بنود الطلب أو أعد إنشاءه بالسلة الحالية",
        }),
      });
    }

    const lockedCoupon = cur.couponCode
      ? await lockCouponForSale(tx, {
          code: cur.couponCode,
          branchId,
          customerId: Number(cur.customerId),
          todayYmd: todayYmdBaghdad(),
          reservationOnlineOrderId: Number(cur.id),
        })
      : null;

    const goodsSubtotalD = round2(
      items.reduce((sum, it) => sum.plus(money(it.total)), money(0)),
    );
    const variantIds = Array.from(new Set(items.map((it) => Number(it.variantId))));
    const variantCostRows = variantIds.length > 0
      ? await tx
          .select({
            variantId: productVariants.id,
            costPrice: productVariants.costPrice,
            isBundle: products.isBundle,
          })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .where(inArray(productVariants.id, variantIds))
      : [];
    const bundleVarIds = variantCostRows
      .filter((r) => Boolean(r.isBundle))
      .map((r) => Number(r.variantId));
    const bundleCosts =
      bundleVarIds.length > 0
        ? await loadBundleUnitCosts(tx, bundleVarIds)
        : new Map<number, string>();
    const baseCostByVariant = new Map<number, Decimal>();
    for (const r of variantCostRows) {
      const vid = Number(r.variantId);
      const costStr =
        Boolean(r.isBundle) && bundleCosts.has(vid)
          ? bundleCosts.get(vid)!
          : String(r.costPrice ?? "0");
      baseCostByVariant.set(vid, money(costStr));
    }
    const pickupUnitIds = Array.from(new Set(items.map((it) => Number(it.productUnitId))));
    const pickupRetailRows =
      pickupUnitIds.length > 0
        ? await tx
            .select({
              unitId: productPrices.productUnitId,
              price: productPrices.price,
            })
            .from(productPrices)
            .where(
              and(
                inArray(productPrices.productUnitId, pickupUnitIds),
                eq(productPrices.priceTier, "RETAIL"),
              ),
            )
        : [];
    const pickupRetailByUnit = new Map(
      pickupRetailRows.map((r) => [Number(r.unitId), money(r.price)]),
    );
    const anyPickupBelowCost = items.some((it) => {
      const baseCost = baseCostByVariant.get(Number(it.variantId)) ?? money(0);
      if (baseCost.lte(0)) return false;
      const lineCostFloor = round2(baseCost.times(Number(it.baseQuantity)));
      const actualTotal = round2(money(it.total));
      if (!actualTotal.lt(lineCostFloor)) return false;
      const catalogRetail = pickupRetailByUnit.get(Number(it.productUnitId));
      if (
        catalogRetail &&
        actualTotal.gte(round2(catalogRetail.times(money(it.quantity))))
      ) {
        return false;
      }
      return true;
    });
    const allowPickupBelowCostApproved = await resolveOnlineOrderAllowBelowCostTx(
      tx,
      cur,
      lockedCoupon,
    );
    const allowPickupBelowCost =
      canCrossBranches(actor) ||
      allowPickupBelowCostApproved ||
      !anyPickupBelowCost;
    const isCredit = input.paymentMethod === "CREDIT";
    const saleInput = {
      sourceType: "ONLINE" as const,
      branchId,
      shiftId: input.shiftId ?? null,
      customerId: Number(cur.customerId),
      lines: items.map((it) => {
        const lineQtyD = money(it.quantity);
        const lineTotalD = round2(money(it.total));
        let uPrice = money(it.unitPrice).toDecimalPlaces(2);
        let gross = uPrice.times(lineQtyD).toDecimalPlaces(2);
        if (lineQtyD.gt(0) && gross.lt(lineTotalD)) {
          uPrice = lineTotalD.dividedBy(lineQtyD).toDecimalPlaces(2, Decimal.ROUND_CEIL);
          gross = uPrice.times(lineQtyD).toDecimalPlaces(2);
        }
        const roundingDiff = gross.gt(lineTotalD)
          ? gross.minus(lineTotalD).toDecimalPlaces(2)
          : money(0);
        return {
          variantId: Number(it.variantId),
          productUnitId: Number(it.productUnitId),
          quantity: String(it.quantity),
          unitPriceOverride: uPrice.toFixed(2),
          ...(roundingDiff.gt(0) ? { discountAmount: roundingDiff.toFixed(2) } : {}),
        };
      }),
      notes: input.notes?.trim()
        ? `استلام حضوري — طلب متجر ${cur.orderNumber} (${input.notes.trim()})`
        : `استلام حضوري — طلب متجر ${cur.orderNumber}`,
      clientRequestId: `online-counter-pickup:${cur.id}`,
      priceOverrideApproved: allowPickupBelowCost,
      creditApproved: false,
      deliveryFree: false,
      deliveryWaivedAmount: null,
      freeShippingPromotionId: null,
      paymentMode: isCredit ? ("CREDIT" as const) : ("PREPAID" as const),
      paymentMethod: isCredit ? undefined : input.paymentMethod,
      paidAmount: isCredit ? "0.00" : goodsSubtotalD.toFixed(2),
      referenceNumber: input.referenceNumber?.trim() || undefined,
      onlineOrderAllocationId: Number(cur.id),
      attributeToUserId: cur.preparedByUserId
        ? Number(cur.preparedByUserId)
        : cur.claimedByUserId
          ? Number(cur.claimedByUserId)
          : actor.userId,
      salesRepId: cur.preparedByUserId
        ? Number(cur.preparedByUserId)
        : cur.claimedByUserId
          ? Number(cur.claimedByUserId)
          : actor.userId,
      attribution: {
        repId: Number(cur.preparedByUserId ?? cur.claimedByUserId ?? actor.userId),
        role: "FULFILLER" as const,
        mode: "DIRECT" as const,
      },
    };

    const sale = await createSaleInTx(tx, saleInput, actor);
    await attributeOnlineOrderInvoicePromotionsTx(tx, {
      cur,
      branchId,
      saleId: sale.invoiceId,
      items,
      lockedCoupon,
      includeFreeShippingFallback: false,
    });
    if (lockedCoupon) {
      const couponMerchDiscount = round2(money(cur.couponDiscount ?? "0"));
      if (couponMerchDiscount.gt(0)) {
        await consumeReservedCoupon(tx, lockedCoupon, {
          onlineOrderId: Number(cur.id),
          invoiceId: sale.invoiceId,
          customerId: Number(cur.customerId),
          branchId,
          discountAmount: couponMerchDiscount.toFixed(2),
          netSales: goodsSubtotalD.toFixed(2),
          userId: actor.userId,
        });
      } else {
        await releaseCouponReservationForOnlineOrder(
          tx,
          Number(cur.id),
          "استلام حضوري من المكتبة (بلا شحن)",
        );
      }
    }

    await tx
      .update(onlineOrders)
      .set({
        invoiceId: sale.invoiceId,
        status: "DELIVERED",
        shippingCost: "0.00",
        deliveryFree: false,
        deliveryWaivedAmount: "0.00",
        freeShippingPromotionId: null,
        deliveryPartyId: null,
        total: sale.total,
      })
      .where(eq(onlineOrders.id, cur.id));

    notifyInput = saleInput;
    notifyResult = sale;
    return {
      orderId: Number(cur.id),
      invoiceId: sale.invoiceId,
      invoiceNumber: sale.invoiceNumber,
      total: sale.total,
      status: "DELIVERED" as const,
    };
  });

  if (notifyInput && notifyResult) {
    try {
      await notifySaleCustomerAfterCommit(notifyInput, notifyResult);
    } catch {
      /* post-commit notification is best effort */
    }
  }
  return outcome;
}
