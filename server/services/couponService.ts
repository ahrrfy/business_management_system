import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { baghdadToday } from "./businessDay";
import { appErrorMessage } from "../../shared/errors";
import { formatActiveDays, isDayActive, type PromotionDesignMeta } from "../../shared/promotionScheduling";
import { formatPromotionSummary } from "../../shared/promotionEngine";
import {
  couponPrograms,
  couponRedemptions,
  couponReservations,
  coupons,
  crmCampaigns,
  customers,
  documentEffects,
  invoices,
  promotions,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { extractAffectedRows, extractInsertId } from "../lib/insertId";
import { DecimalInput, money, round2, toDbMoney } from "./money";
import type Decimal from "decimal.js";
import type { PriceTier } from "./pricing";

export interface LockedCoupon {
  couponId: number;
  programId: number;
  promotionId: number;
  code: string;
  perCouponLimit: number;
  customerId: number | null;
  programName: string;
  maxDiscountAmount?: string | null;
  minOrderSpend?: string | null;
  freeShipping?: boolean;
  shippingDiscountAmount?: string | null;
  affiliateCommissionRate?: string | null;
  affiliateName?: string | null;
  affiliatePhone?: string | null;
  allowBelowCost?: boolean;
}

/**
 * حساب عمولة المسوق بالدينار بدقة decimal.js وتقريب HALF_UP.
 */
export function calculateAffiliateCommission(
  netRevenue: DecimalInput,
  commissionRate?: DecimalInput | null,
): Decimal {
  if (commissionRate == null) return money(0);
  const rev = money(netRevenue);
  const rate = money(commissionRate);
  if (rev.lte(0) || rate.lte(0)) return money(0);
  return round2(rev.mul(rate).dividedBy(100));
}

export function normalizeCouponCode(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

export function hashCouponCode(value: string): string {
  return createHash("sha256").update(normalizeCouponCode(value), "utf8").digest("hex");
}

function dateYmd(value: Date | string | null): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

async function selectCouponContext(tx: Tx, normalizedCode: string, lock: boolean) {
  const baseJoin = tx.select({
    coupon: coupons,
    program: couponPrograms,
    promotion: promotions,
    campaign: crmCampaigns,
  }).from(coupons)
    .innerJoin(couponPrograms, eq(coupons.programId, couponPrograms.id))
    .innerJoin(promotions, eq(couponPrograms.promotionId, promotions.id));
  const joined =
    typeof (baseJoin as unknown as { leftJoin?: unknown }).leftJoin === "function"
      ? baseJoin.leftJoin(
          crmCampaigns,
          eq(
            sql`COALESCE(${couponPrograms.campaignId}, ${promotions.campaignId})`,
            crmCampaigns.id,
          ),
        )
      : (baseJoin as unknown as { where: typeof baseJoin.where });
  const query = joined.where(eq(coupons.codeHash, hashCouponCode(normalizedCode))).limit(1);
  return (lock ? await query.for("update") : await query)[0] ?? null;
}

/**
 * قفل ترتيب فقط لمسار dispatch: يكتسب الصفوف نفسها التي يقفلها create قبل productUnit/stock،
 * ثم يعيد lockCouponForSale الفحص الكامل re-entrantly بعد قفل الطلب الحالي.
 */
export async function prelockCouponForOnlineDispatch(tx: Tx, code: string): Promise<void> {
  const normalized = normalizeCouponCode(code);
  if (!normalized) throw new TRPCError({ code: "BAD_REQUEST", message: "رمز الكوبون مطلوب" });
  if (!await selectCouponContext(tx, normalized, true)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "رمز الكوبون غير صحيح" });
  }
}

/**
 * يفحص الكوبون وبرنامجه داخل معاملة البيع.
 * `options.lock=false` مخصّص للتسعيرة القارئة فقط: لا FOR UPDATE ولا تنظيف حجوزات منتهية؛
 * الإنشاء/الاستهلاك يبقيان على القفل افتراضياً لمنع تجاوز الحدود بالتزامن.
 */
export async function lockCouponForSale(
  tx: Tx,
  input: {
    code: string;
    branchId: number;
    customerId: number | null;
    todayYmd: string;
    /** إجمالي سلة الشراء للتحقق من الحد الأدنى للطلب (minOrderSpend) */
    subtotal?: DecimalInput | null;
    /** طلب متجر يستهلك حجزه هو؛ يُستثنى هذا الحجز وحده من عدّ الحجوزات النشطة. */
    reservationOnlineOrderId?: number | null;
    /** واجهة المتجر لا تقبل قسيمة شخصية بلا إثبات جلسة مطابق للعميل المعيّن. */
    requireAuthenticatedAssignedCustomer?: boolean;
    authenticatedCustomerId?: number | null;
  },
  options: { lock?: boolean } = {},
): Promise<LockedCoupon> {
  const normalized = normalizeCouponCode(input.code);
  if (!normalized) throw new TRPCError({ code: "BAD_REQUEST", message: "رمز الكوبون مطلوب" });

  const shouldLock = options.lock !== false;
  const row = await selectCouponContext(tx, normalized, shouldLock);

  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "رمز الكوبون غير صحيح" });
  if (row.program.branchId != null && Number(row.program.branchId) !== input.branchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الكوبون لا يخص هذا الفرع" });
  }
  if (row.promotion.branchId != null && Number(row.promotion.branchId) !== input.branchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "العرض لا يخص هذا الفرع" });
  }
  if (input.subtotal != null && row.promotion.minOrderSpend != null) {
    const minSpend = money(row.promotion.minOrderSpend);
    if (minSpend.gt(0) && money(input.subtotal).lt(minSpend)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لم يبلغ إجمالي الطلب الحد الأدنى لتفعيل الكوبون",
          why: `الحد الأدنى المطلوب لتفعيل هذا الكوبون هو ${minSpend.toFixed(2)} د.ع بينما إجمالي طلبك الحالي ${money(input.subtotal).toFixed(2)} د.ع`,
          doThis: "أضف المزيد من المنتجات إلى سلة الشراء لتفعيل الكوبون",
        }),
      });
    }
  }
  const assignedCustomerId = row.coupon.customerId == null ? null : Number(row.coupon.customerId);
  if (
    assignedCustomerId != null &&
    input.requireAuthenticatedAssignedCustomer === true &&
    input.authenticatedCustomerId !== assignedCustomerId
  ) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الكوبون الشخصي يتطلب جلسة العميل الموثّقة" });
  }
  if (assignedCustomerId != null && assignedCustomerId !== input.customerId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الكوبون مخصص لعميل آخر" });
  }

  // القفل أعلاه يشمل صف البرنامج أيضاً، فيُسلسل قسيمتين مختلفتين من البرنامج نفسه لعميل واحد؛
  // وإلا استطاع طلبان متزامنان تجاوز perCustomerLimit مع أن كل واحد قفل صف قسيمته فقط.
  // التسعيرة lock=false قارئة محضة؛ عامل الانتهاء/مسار الإنشاء هما من يحرران الصفوف فعلياً.
  if (shouldLock) {
    await tx
      .update(couponReservations)
      .set({
        status: "RELEASED",
        releasedAt: sql`CURRENT_TIMESTAMP(3)`,
        releaseReason: "انتهت مهلة الحجز",
      })
      .where(and(
        eq(couponReservations.status, "ACTIVE"),
        sql`${couponReservations.expiresAt} IS NOT NULL AND ${couponReservations.expiresAt} <= CURRENT_TIMESTAMP(3)`,
        or(
          eq(couponReservations.couponId, row.coupon.id),
          input.customerId == null
            ? undefined
            : and(
                eq(couponReservations.programId, row.program.id),
                eq(couponReservations.customerId, input.customerId),
              ),
        ),
      ));
  }

  const ownReservationId = input.reservationOnlineOrderId ?? null;
  let consumingOwnReservation = false;
  if (ownReservationId != null) {
    if (!shouldLock) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "استهلاك حجز القسيمة يتطلب قفلاً ذرياً" });
    }
    const own = (await tx
      .select()
      .from(couponReservations)
      .where(and(
        eq(couponReservations.onlineOrderId, ownReservationId),
        eq(couponReservations.status, "ACTIVE"),
      ))
      .for("update")
      .limit(1))[0];
    if (
      !own || Number(own.couponId) !== Number(row.coupon.id) ||
      Number(own.programId) !== Number(row.program.id) ||
      Number(own.customerId) !== Number(input.customerId) ||
      (own.expiresAt != null && own.expiresAt.getTime() <= Date.now())
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "حجز القسيمة غير موجود أو انتهت صلاحيته" });
    }
    consumingOwnReservation = true;
  }

  // الحجز النشط وعدٌ سبق فحصه وتسعيره. REDEEMED قد يعني أن وعداً legacy آخر سبق إلى
  // dispatch؛ نفي بالحجز المملوك ولا نعيد الحدود/التاريخ. VOID إبطال إداري صريح فيبقى مغلقاً.
  if (row.coupon.status === "VOID" || (row.coupon.status === "REDEEMED" && !consumingOwnReservation)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الكوبون مستخدم أو ملغى" });
  }
  if (!consumingOwnReservation) {
    if (row.campaign != null) {
      if (row.campaign.status !== "ACTIVE") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "الكوبون مرتبط بحملة تسويقية غير نشطة",
            why: `حالة الحملة التسويقية المرتبطة حاليا هي ${row.campaign.status}`,
            doThis: "استخدم كوبونا من حملة نشطة او فعل الحملة التسويقية من ادارة CRM",
          }),
        });
      }
      const campStart = dateYmd(row.campaign.startsOn);
      const campEnd = dateYmd(row.campaign.endsOn);
      if ((campStart != null && input.todayYmd < campStart) || (campEnd != null && input.todayYmd > campEnd)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "الكوبون خارج فترة سريان الحملة التسويقية",
            why: "تاريخ اليوم خارج نافذة البداية والنهاية المحددة للحملة التسويقية",
            doThis: "تحقق من تواريخ الحملة التسويقية او استخدم كوبونا ساري المفعول",
          }),
        });
      }
    }
    if (row.program.status !== "ACTIVE") throw new TRPCError({ code: "BAD_REQUEST", message: "برنامج الكوبون غير نشط" });
    if (!row.promotion.isActive || row.promotion.applicationMode !== "COUPON") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "العرض المرتبط بالكوبون غير نشط" });
    }
    const from = dateYmd(row.program.validFrom)!;
    const to = dateYmd(row.program.validTo);
    if (input.todayYmd < from || (to != null && input.todayYmd > to)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "الكوبون خارج مدة الصلاحية" });
    }

    const designMeta = (row.program.designJson ?? {}) as PromotionDesignMeta;
    if (
      designMeta.bounceBackValidityDays &&
      designMeta.bounceBackValidityDays > 0 &&
      row.coupon.issuedAt
    ) {
      const bounceValidUntilYmd = new Date(
        new Date(row.coupon.issuedAt).getTime() +
          designMeta.bounceBackValidityDays * 24 * 60 * 60 * 1000 +
          3 * 60 * 60 * 1000,
      )
        .toISOString()
        .slice(0, 10);
      if (input.todayYmd > bounceValidUntilYmd) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "انتهت صلاحية قسيمة الزيارة القادمة",
            why: `كانت القسيمة صالحة لغاية ${bounceValidUntilYmd} (${designMeta.bounceBackValidityDays} يوماً من الإصدار)`,
            doThis: "اطلب من العميل استخدام قسيمة سارية الصلاحية أو أتمم البيع بدون القسيمة المنتهية",
          }),
        });
      }
    }
    if (!isDayActive(input.todayYmd, designMeta.activeDays)) {
      const allowedDaysText = formatActiveDays(designMeta.activeDays);
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الكوبون غير متاح للاستخدام اليوم",
          why: `هذا الكوبون مخصص لأيام محددة: ${allowedDaysText}`,
          doThis: "يرجى استخدام الكوبون في الأيام المسموح بها للعرض",
        }),
      });
    }
  }

  if (!consumingOwnReservation) {
    // يجب أن تكون قراءات الحدود locking/current reads. في MySQL REPEATABLE READ، SELECT count
    // عادي قد يعيد snapshot أُنشئت قبل انتظار قفل القسيمة/البرنامج، فيفوّت حجز الفائز الذي
    // التزم للتو. قراءة المعرفات FOR UPDATE ترى الحالة الحالية وتغلق النطاق المفهرس.
    const activeCouponHoldsQuery = tx
      .select({ id: couponReservations.id })
      .from(couponReservations)
      .where(and(
        eq(couponReservations.couponId, row.coupon.id),
        eq(couponReservations.status, "ACTIVE"),
        sql`(${couponReservations.expiresAt} IS NULL OR ${couponReservations.expiresAt} > CURRENT_TIMESTAMP(3))`,
      ));
    const activeCouponHolds = shouldLock
      ? await activeCouponHoldsQuery.for("update")
      : await activeCouponHoldsQuery;
    if (
      Number(row.coupon.redemptionCount) + activeCouponHolds.length >=
      Number(row.program.perCouponLimit)
    ) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "استُنفدت مرات استخدام الكوبون" });
    }
    if (input.customerId != null) {
      const usedQuery = tx
        .select({ id: couponRedemptions.id })
        .from(couponRedemptions)
        .where(and(
          eq(couponRedemptions.programId, row.program.id),
          eq(couponRedemptions.customerId, input.customerId),
        ));
      const used = shouldLock ? await usedQuery.for("update") : await usedQuery;
      const heldQuery = tx
        .select({ id: couponReservations.id })
        .from(couponReservations)
        .where(and(
          eq(couponReservations.programId, row.program.id),
          eq(couponReservations.customerId, input.customerId),
          eq(couponReservations.status, "ACTIVE"),
          sql`(${couponReservations.expiresAt} IS NULL OR ${couponReservations.expiresAt} > CURRENT_TIMESTAMP(3))`,
        ));
      const held = shouldLock ? await heldQuery.for("update") : await heldQuery;
      if (
        used.length + held.length >=
        Number(row.program.perCustomerLimit)
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "بلغ العميل الحد المسموح لهذا البرنامج" });
      }
    }
  }
  return {
    couponId: Number(row.coupon.id),
    programId: Number(row.program.id),
    promotionId: Number(row.promotion.id),
    code: normalized,
    perCouponLimit: Number(row.program.perCouponLimit),
    customerId: assignedCustomerId,
    programName: row.program.name,
    maxDiscountAmount: row.promotion.maxDiscountAmount ? String(row.promotion.maxDiscountAmount) : null,
    minOrderSpend: row.promotion.minOrderSpend ? String(row.promotion.minOrderSpend) : "0.00",
    freeShipping: Boolean(row.promotion.freeShipping) || row.promotion.type === "FREE_SHIPPING",
    shippingDiscountAmount: row.promotion.shippingDiscountAmount ? String(row.promotion.shippingDiscountAmount) : "0.00",
    affiliateCommissionRate: row.program.affiliateCommissionRate ? String(row.program.affiliateCommissionRate) : "0.00",
    affiliateName: row.program.affiliateName ?? null,
    affiliatePhone: row.program.affiliatePhone ?? null,
    allowBelowCost: Boolean(row.promotion.allowBelowCost),
  };
}

/** يحجز استعمال القسيمة للطلب بلا زيادة redemptionCount؛ يجب استدعاؤه في معاملة إنشاء الطلب. */
export async function reserveCouponForOnlineOrder(
  tx: Tx,
  coupon: LockedCoupon,
  input: {
    onlineOrderId: number;
    customerId: number;
    branchId: number;
    discountAmount: string;
    expiresAt: Date;
  },
): Promise<void> {
  if (money(input.discountAmount).lte(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الكوبون لا ينطبق على أصناف الطلب" });
  }
  if (coupon.customerId != null && coupon.customerId !== input.customerId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الكوبون مخصص لعميل آخر" });
  }
  const existingReleased = (
    await tx
      .select({ id: couponReservations.id, status: couponReservations.status })
      .from(couponReservations)
      .where(eq(couponReservations.onlineOrderId, input.onlineOrderId))
      .for("update")
      .limit(1)
  )[0];
  if (existingReleased) {
    if (existingReleased.status !== "RELEASED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "حجز القسيمة مسجّل مسبقاً على هذا الطلب",
          why: `حالة حجز القسيمة الحالية على الطلب هي ${existingReleased.status}`,
          doThis: "أعد تحميل تفاصيل الطلب للتحقق من حالة القسيمة",
        }),
      });
    }
    await tx
      .update(couponReservations)
      .set({
        couponId: coupon.couponId,
        programId: coupon.programId,
        customerId: input.customerId,
        branchId: input.branchId,
        discountAmount: toDbMoney(input.discountAmount),
        status: "ACTIVE",
        expiresAt: input.expiresAt,
        releasedAt: null,
        releaseReason: null,
      })
      .where(eq(couponReservations.id, Number(existingReleased.id)));
    return;
  }
  await tx.insert(couponReservations).values({
    couponId: coupon.couponId,
    programId: coupon.programId,
    onlineOrderId: input.onlineOrderId,
    customerId: input.customerId,
    branchId: input.branchId,
    discountAmount: toDbMoney(input.discountAmount),
    status: "ACTIVE",
    expiresAt: input.expiresAt,
  });
}

/** التأكيد قبل انتهاء PENDING يحوّل الحجز المؤقت إلى وعدٍ بلا مهلة حتى الإرسال أو الإلغاء.
 *  لا يُثبّت حجزاً منتهي المهلة أو كوبوناً ملغياً/منتهياً/مستهلك الحدّ؛ يُحرّره ويعيد 0 ليُعاد التحقق عبر lockCouponForSale. */
export async function confirmCouponReservationForOnlineOrder(tx: Tx, onlineOrderId: number): Promise<number> {
  const activeRows = await tx
    .select({
      reservationId: couponReservations.id,
      couponId: couponReservations.couponId,
      programId: couponReservations.programId,
      customerId: couponReservations.customerId,
      expiresAt: couponReservations.expiresAt,
      couponStatus: coupons.status,
      redemptionCount: coupons.redemptionCount,
      perCouponLimit: couponPrograms.perCouponLimit,
      perCustomerLimit: couponPrograms.perCustomerLimit,
      validFrom: couponPrograms.validFrom,
      validTo: couponPrograms.validTo,
      programStatus: couponPrograms.status,
    })
    .from(couponReservations)
    .innerJoin(coupons, eq(couponReservations.couponId, coupons.id))
    .innerJoin(couponPrograms, eq(couponReservations.programId, couponPrograms.id))
    .where(
      and(
        eq(couponReservations.onlineOrderId, onlineOrderId),
        eq(couponReservations.status, "ACTIVE"),
      ),
    )
    .for("update");

  if (!activeRows.length) return 0;

  const today = baghdadToday();
  const nowMs = Date.now();
  let confirmedCount = 0;

  for (const row of activeRows) {
    const expired = row.expiresAt != null && row.expiresAt.getTime() <= nowMs;
    const validFromYmd = dateYmd(row.validFrom);
    const validToYmd = dateYmd(row.validTo);
    const validCoupon =
      row.couponStatus === "ACTIVE" &&
      row.programStatus === "ACTIVE" &&
      (!validFromYmd || validFromYmd <= today) &&
      (!validToYmd || validToYmd >= today) &&
      Number(row.redemptionCount) < Number(row.perCouponLimit);

    let withinCustomerLimit = true;
    if (validCoupon && row.customerId != null && Number(row.perCustomerLimit) > 0) {
      const usedCount = Number(
        (
          await tx
            .select({ n: sql<number>`COUNT(*)` })
            .from(couponRedemptions)
            .where(
              and(
                eq(couponRedemptions.programId, Number(row.programId)),
                eq(couponRedemptions.customerId, Number(row.customerId)),
              ),
            )
        )[0]?.n ?? 0,
      );
      withinCustomerLimit = usedCount < Number(row.perCustomerLimit);
    }

    if (expired || !validCoupon || !withinCustomerLimit) {
      await tx
        .update(couponReservations)
        .set({
          status: "RELEASED",
          releasedAt: sql`CURRENT_TIMESTAMP(3)`,
          releaseReason: expired
            ? "انتهت مهلة حجز الكوبون قبل التأكيد"
            : "انتهت صلاحية الكوبون أو اكتمل حد استخدامه",
        })
        .where(eq(couponReservations.id, Number(row.reservationId)));
      continue;
    }

    const res = await tx
      .update(couponReservations)
      .set({ expiresAt: null })
      .where(
        and(
          eq(couponReservations.id, Number(row.reservationId)),
          eq(couponReservations.status, "ACTIVE"),
        ),
      );
    confirmedCount += extractAffectedRows(res);
  }
  return confirmedCount;
}

/** التراجع عن التأكيد الهاتفي لطلب لم يُفوتر بعد يعيد نافذة انتهاء حجز الكوبون بدل قفله للأبد. */
export async function unconfirmCouponReservationForOnlineOrder(
  tx: Tx,
  onlineOrderId: number,
  expiresAt: Date,
): Promise<number> {
  const result = await tx
    .update(couponReservations)
    .set({ expiresAt })
    .where(and(
      eq(couponReservations.onlineOrderId, onlineOrderId),
      eq(couponReservations.status, "ACTIVE"),
    ));
  return extractAffectedRows(result);
}

/** إلغاء/انتهاء قبل SHIPPED يحرر الحجز فقط؛ الاسترداد بعد الإرسال سياسة مالية مستقلة. */
export async function releaseCouponReservationForOnlineOrder(
  tx: Tx,
  onlineOrderId: number | readonly number[],
  reason: string,
): Promise<number> {
  const orderIds = Array.isArray(onlineOrderId) ? [...onlineOrderId] : [onlineOrderId];
  if (!orderIds.length) return 0;
  const result = await tx
    .update(couponReservations)
    .set({
      status: "RELEASED",
      releasedAt: sql`CURRENT_TIMESTAMP(3)`,
      releaseReason: reason.trim().slice(0, 120),
    })
    .where(and(
      orderIds.length === 1
        ? eq(couponReservations.onlineOrderId, orderIds[0])
        : inArray(couponReservations.onlineOrderId, orderIds),
      eq(couponReservations.status, "ACTIVE"),
    ));
  return extractAffectedRows(result);
}

export type CouponConsumptionInput = {
  invoiceId: number;
  customerId: number | null;
  branchId: number;
  discountAmount: string;
  userId: number;
  /** إجمالي صافي المبيعات لحساب عمولة المسوق إن وُجدت نسبة عمولة */
  netSales?: DecimalInput | null;
  /** كوبون شحن مجاني استُحقّ على الفاتورة حتى لو أُجِّل إسناد التوصيل (discountAmount = 0.00). */
  freeShippingApplied?: boolean;
};

async function recordCouponConsumption(
  tx: Tx,
  coupon: LockedCoupon,
  input: CouponConsumptionInput,
  options: { allowRedeemedOwnedReservation: boolean },
): Promise<void> {
  if (money(input.discountAmount).lte(0) && !input.freeShippingApplied && !coupon.freeShipping) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الكوبون لا ينطبق على أصناف الفاتورة" });
  }

  const affiliateCommission =
    input.netSales != null && coupon.affiliateCommissionRate != null
      ? calculateAffiliateCommission(input.netSales, coupon.affiliateCommissionRate)
      : money("0");

  await tx.insert(couponRedemptions).values({
    couponId: coupon.couponId,
    programId: coupon.programId,
    invoiceId: input.invoiceId,
    customerId: input.customerId,
    branchId: input.branchId,
    discountAmount: toDbMoney(input.discountAmount),
    affiliateCommissionAmount: toDbMoney(affiliateCommission),
    redeemedBy: input.userId,
  });
  const incremented = await tx.update(coupons).set({
    redemptionCount: sql`${coupons.redemptionCount} + 1`,
    status: sql`CASE WHEN ${coupons.redemptionCount} + 1 >= ${coupon.perCouponLimit} THEN 'REDEEMED' ELSE 'ACTIVE' END`,
  }).where(and(
    eq(coupons.id, coupon.couponId),
    options.allowRedeemedOwnedReservation
      ? inArray(coupons.status, ["ACTIVE", "REDEEMED"])
      : eq(coupons.status, "ACTIVE"),
  ));
  // كل couponRedemption يقابله increment واحد داخل المعاملة نفسها. مسار الحجز المملوك وحده
  // يسمح بصف REDEEMED (وعد legacy زائد الحد)؛ VOID وأي صف مفقود يفشلان وتُلفّ الإدخالة أعلاه.
  if (extractAffectedRows(incremented) !== 1) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة القسيمة أثناء الاستهلاك" });
  }
}

export async function consumeCoupon(
  tx: Tx,
  coupon: LockedCoupon,
  input: CouponConsumptionInput,
): Promise<void> {
  await recordCouponConsumption(tx, coupon, input, { allowRedeemedOwnedReservation: false });
}

/** الاستهلاك النهائي لحجز طلب عند SHIPPED: redemption + عدّاد + انتقال الحجز في معاملة واحدة. */
export async function consumeReservedCoupon(
  tx: Tx,
  coupon: LockedCoupon,
  input: {
    onlineOrderId: number;
    invoiceId: number;
    customerId: number;
    branchId: number;
    discountAmount: string;
    netSales?: string;
    userId: number;
  },
): Promise<void> {
  const reservation = (await tx
    .select()
    .from(couponReservations)
    .where(and(
      eq(couponReservations.onlineOrderId, input.onlineOrderId),
      eq(couponReservations.status, "ACTIVE"),
    ))
    .for("update")
    .limit(1))[0];
  if (
    !reservation || Number(reservation.couponId) !== coupon.couponId ||
    Number(reservation.programId) !== coupon.programId ||
    Number(reservation.customerId) !== input.customerId ||
    (reservation.expiresAt != null && reservation.expiresAt.getTime() <= Date.now())
  ) {
    throw new TRPCError({ code: "CONFLICT", message: "حجز القسيمة غير موجود أو انتهت صلاحيته" });
  }
  // لا يُفتح REDEEMED للاستهلاك العام: الوصول هنا مشروط بحجز ACTIVE مملوك ومقفول أعلاه.
  const effectiveDiscountAmount = money(input.discountAmount).gt(0)
    ? input.discountAmount
    : String(reservation.discountAmount);
  await recordCouponConsumption(
    tx,
    coupon,
    { ...input, discountAmount: effectiveDiscountAmount },
    { allowRedeemedOwnedReservation: true },
  );
  const transitioned = await tx
    .update(couponReservations)
    .set({ status: "REDEEMED", redeemedAt: sql`CURRENT_TIMESTAMP(3)`, expiresAt: null })
    .where(and(
      eq(couponReservations.id, Number(reservation.id)),
      eq(couponReservations.status, "ACTIVE"),
    ));
  if (extractAffectedRows(transitioned) !== 1) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة حجز القسيمة أثناء الإرسال" });
  }
}

/**
 * يحرّر أي قسيمة استُهلكت على الفاتورة عند إرجاعها بالكامل (`invoices.status = 'RETURNED'`)
 * أو فشل توصيل الطرد، بنفس عقد `couponExecutor` في محرّك العكس:
 * إنقاص `redemptionCount`، وإعادة `REDEEMED -> ACTIVE` (أو `VOID` إن انتهت الصلاحية، مع عدم المساس بـ `VOID` الإداري)،
 * وحفظ أثر `documentEffects` `REVERSE` لتاريخ الكوبون، وحذف صف `couponRedemptions` وتحرير حجز الطلب الإلكتروني المرتبط.
 */
export async function releaseRedeemedCouponsForFullReturnTx(
  tx: Tx,
  input: { invoiceId: number; onlineOrderIds?: readonly number[]; reason?: string | null },
): Promise<number> {
  const redemptions = await tx
    .select()
    .from(couponRedemptions)
    .where(eq(couponRedemptions.invoiceId, input.invoiceId))
    .for("update");
  if (redemptions.length === 0) return 0;

  const todayYmd = baghdadToday();
  let releasedCount = 0;
  for (const redemption of redemptions) {
    const couponRow = (
      await tx
        .select({ coupon: coupons, program: couponPrograms })
        .from(coupons)
        .leftJoin(couponPrograms, eq(coupons.programId, couponPrograms.id))
        .where(eq(coupons.id, Number(redemption.couponId)))
        .for("update")
        .limit(1)
    )[0];
    const coupon = couponRow?.coupon;
    if (coupon) {
      const program = couponRow?.program ?? null;
      const validToYmd = dateYmd(program?.validTo ?? null);
      const bounceDays = Number(
        (program?.designJson as { bounceBackValidityDays?: number } | null)
          ?.bounceBackValidityDays ?? 0,
      );
      const bounceExpired =
        bounceDays > 0 &&
        coupon.issuedAt != null &&
        todayYmd >
          new Date(
            new Date(coupon.issuedAt).getTime() +
              bounceDays * 86_400_000 +
              3 * 3_600_000,
          )
            .toISOString()
            .slice(0, 10);
      const directExpiresRaw = (coupon as { expiresAt?: Date | string | null })
        .expiresAt;
      const directExpired =
        directExpiresRaw != null &&
        new Date(directExpiresRaw).getTime() <= Date.now();
      const couponExpired =
        program?.status === "ENDED" ||
        (validToYmd != null && todayYmd > validToYmd) ||
        bounceExpired ||
        directExpired;

      await tx
        .update(coupons)
        .set({
          redemptionCount: sql`GREATEST(${coupons.redemptionCount} - 1, 0)`,
          status: couponExpired
            ? sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN 'VOID' ELSE ${coupons.status} END`
            : sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN 'ACTIVE' ELSE ${coupons.status} END`,
          ...(couponExpired
            ? {
                voidedAt: sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN COALESCE(${coupons.voidedAt}, CURRENT_TIMESTAMP) ELSE ${coupons.voidedAt} END`,
              }
            : {}),
        })
        .where(eq(coupons.id, Number(coupon.id)));
    }

    let applyEffectId = (
      await tx
        .select({ id: documentEffects.id })
        .from(documentEffects)
        .where(
          and(
            eq(documentEffects.documentType, "INVOICE"),
            eq(documentEffects.documentId, input.invoiceId),
            eq(documentEffects.effectKind, "COUPON"),
            eq(documentEffects.phase, "APPLY"),
            eq(documentEffects.effectTable, "couponRedemptions"),
            eq(documentEffects.effectRowId, Number(redemption.id)),
          ),
        )
        .limit(1)
    )[0]?.id;
    if (applyEffectId == null) {
      applyEffectId = extractInsertId(
        await tx.insert(documentEffects).values({
          documentType: "INVOICE",
          documentId: input.invoiceId,
          effectKind: "COUPON",
          phase: "APPLY",
          effectTable: "couponRedemptions",
          effectRowId: Number(redemption.id),
          signedAmount: toDbMoney(redemption.discountAmount),
          branchId: Number(redemption.branchId),
          actorUserId: Number(redemption.redeemedBy),
          payloadJson: {
            couponId: Number(redemption.couponId),
            programId: Number(redemption.programId),
          },
        }),
      );
    }

    await tx.insert(documentEffects).values({
      documentType: "INVOICE",
      documentId: input.invoiceId,
      effectKind: "COUPON",
      phase: "REVERSE",
      effectTable: "couponRedemptions",
      effectRowId: Number(redemption.id),
      signedAmount: toDbMoney(money(redemption.discountAmount).negated()),
      branchId: Number(redemption.branchId),
      reversalOfEffectId: Number(applyEffectId),
      reason: (input.reason ?? "مرتجع كامل للفاتورة").trim().slice(0, 200),
      payloadJson: {
        released: true,
        releaseSource: "FULL_RETURN",
        couponId: Number(redemption.couponId),
        programId: Number(redemption.programId),
        invoiceId: Number(redemption.invoiceId),
        customerId:
          redemption.customerId == null ? null : Number(redemption.customerId),
        discountAmount: String(redemption.discountAmount),
        redeemedBy: Number(redemption.redeemedBy),
        redeemedAt: redemption.redeemedAt?.toISOString?.() ?? null,
        couponStatusBefore: coupon?.status ?? null,
      },
    });
    await tx
      .delete(couponRedemptions)
      .where(eq(couponRedemptions.id, Number(redemption.id)));
    releasedCount += 1;
  }

  if (input.onlineOrderIds && input.onlineOrderIds.length > 0) {
    await tx
      .update(couponReservations)
      .set({
        status: "RELEASED",
        releasedAt: sql`CURRENT_TIMESTAMP(3)`,
        releaseReason: (input.reason ?? "مرتجع كامل للفاتورة").trim().slice(0, 120),
      })
      .where(
        and(
          inArray(couponReservations.onlineOrderId, [...input.onlineOrderIds]),
          inArray(couponReservations.status, ["ACTIVE", "REDEEMED"]),
        ),
      );
  }
  return releasedCount;
}

export interface CouponProgramPerformance {
  programId: number;
  issuedCoupons: number;
  activeCoupons: number;
  voidedCoupons: number;
  invoiceCount: number;
  redeemedDiscount: string;
  linkedNetSales: string;
  linkedGrossProfit: string;
  lastRedeemedAt: Date | null;
}

/** ملخص البرامج من الإصدارات والاستردادات الفعلية؛ الفواتير الملغاة/المصححة لا تُعدّ أداءً. */
export async function loadCouponProgramPerformance(
  tx: Tx,
  branchId: number | null,
): Promise<Map<number, CouponProgramPerformance>> {
  const couponCounts = await tx
    .select({
      programId: coupons.programId,
      issuedCoupons: sql<number>`COUNT(*)`,
      activeCoupons: sql<number>`SUM(CASE WHEN ${coupons.status} = 'ACTIVE' THEN 1 ELSE 0 END)`,
      voidedCoupons: sql<number>`SUM(CASE WHEN ${coupons.status} = 'VOID' THEN 1 ELSE 0 END)`,
    })
    .from(coupons)
    .innerJoin(couponPrograms, eq(couponPrograms.id, coupons.programId))
    .where(branchId == null ? undefined : or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, branchId)))
    .groupBy(coupons.programId);

  const redemptionRows = await tx
    .select({
      programId: couponRedemptions.programId,
      invoiceCount: sql<number>`COUNT(DISTINCT ${couponRedemptions.invoiceId})`,
      redeemedDiscount: sql<string>`COALESCE(SUM(${couponRedemptions.discountAmount}), 0)`,
      linkedNetSales: sql<string>`COALESCE(SUM(GREATEST(${invoices.total} - ${invoices.returnedTotal}, 0)), 0)`,
      // محافظ عمداً في المرتجع الجزئي: costTotal لا يُخفّض هنا، فلا نعرض ربحاً متفائلاً كاذباً.
      linkedGrossProfit: sql<string>`COALESCE(SUM(GREATEST(${invoices.total} - ${invoices.returnedTotal}, 0) - ${invoices.costTotal}), 0)`,
      lastRedeemedAt: sql<Date | null>`MAX(${couponRedemptions.redeemedAt})`,
    })
    .from(couponRedemptions)
    .innerJoin(invoices, eq(invoices.id, couponRedemptions.invoiceId))
    .where(
      and(
        branchId == null ? undefined : eq(couponRedemptions.branchId, branchId),
        notInArray(invoices.status, ["CANCELLED", "RETURNED", "SUPERSEDED"]),
      ),
    )
    .groupBy(couponRedemptions.programId);

  const result = new Map<number, CouponProgramPerformance>();
  for (const row of couponCounts) {
    const programId = Number(row.programId);
    result.set(programId, {
      programId,
      issuedCoupons: Number(row.issuedCoupons ?? 0),
      activeCoupons: Number(row.activeCoupons ?? 0),
      voidedCoupons: Number(row.voidedCoupons ?? 0),
      invoiceCount: 0,
      redeemedDiscount: "0.00",
      linkedNetSales: "0.00",
      linkedGrossProfit: "0.00",
      lastRedeemedAt: null,
    });
  }
  for (const row of redemptionRows) {
    const programId = Number(row.programId);
    const current = result.get(programId) ?? {
      programId,
      issuedCoupons: 0,
      activeCoupons: 0,
      voidedCoupons: 0,
      invoiceCount: 0,
      redeemedDiscount: "0.00",
      linkedNetSales: "0.00",
      linkedGrossProfit: "0.00",
      lastRedeemedAt: null,
    };
    result.set(programId, {
      ...current,
      invoiceCount: Number(row.invoiceCount ?? 0),
      redeemedDiscount: toDbMoney(row.redeemedDiscount),
      linkedNetSales: toDbMoney(row.linkedNetSales),
      linkedGrossProfit: toDbMoney(row.linkedGrossProfit),
      lastRedeemedAt: row.lastRedeemedAt == null ? null : new Date(row.lastRedeemedAt),
    });
  }
  return result;
}

export interface IssuedCouponDetail {
  assignedCustomerName: string | null;
  assignedCustomerPhone: string | null;
  redeemedDiscount: string;
  lastInvoiceId: number | null;
  lastInvoiceNumber: string | null;
  lastInvoiceTotal: string | null;
  lastInvoiceStatus: string | null;
  lastRedeemedAt: Date | null;
  /**
   * تاريخُ الاستبدالات المُلغاة (Codex P2): إلغاءُ البيع بكوبونٍ يحذف صفَّ الاسترداد كي يتحرّر
   * الكوبون لعميله، لكنّ محرّكَ العكس يحفظ حمولةَ الاسترداد كاملةً في صفّ `documentEffects` REVERSE.
   * نقرؤها هنا فيرى الموظّف أنّ الكوبون **استُبدل ثمّ أُلغي** (لا «لم يُستبدل قطّ») ويتتبّع الإلغاء
   * إلى فاتورته — وتبقى مُستبعَدةً من عدّ الأهليّة (`lockCouponForSale` يعدّ الصفوفَ الحيّة وحدها).
   */
  reversedRedemptionCount: number;
  lastReversedInvoiceId: number | null;
  lastReversedInvoiceNumber: string | null;
  lastReversedInvoiceStatus: string | null;
  lastReversedRedeemedAt: Date | null;
}

/** تفاصيل صفحة إصدار واحدة بلا N+1: أسماء المخصص لهم + أحدث فاتورة + مجموع الاستردادات. */
export async function loadIssuedCouponDetails(
  tx: Tx,
  rows: Array<{ id: number; customerId: number | null }>,
): Promise<Map<number, IssuedCouponDetail>> {
  const couponIds = rows.map((row) => row.id);
  if (!couponIds.length) return new Map();
  const customerIds = Array.from(new Set(rows.flatMap((row) => row.customerId == null ? [] : [row.customerId])));
  const customerRows = customerIds.length
    ? await tx.select({ id: customers.id, name: customers.name, phone: customers.phone }).from(customers).where(inArray(customers.id, customerIds))
    : [];
  const customerMap = new Map(customerRows.map((row) => [Number(row.id), { name: row.name, phone: row.phone }]));
  const redemptions = await tx
    .select({
      couponId: couponRedemptions.couponId,
      discountAmount: couponRedemptions.discountAmount,
      redeemedAt: couponRedemptions.redeemedAt,
      invoiceId: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceTotal: invoices.total,
      invoiceStatus: invoices.status,
    })
    .from(couponRedemptions)
    .innerJoin(invoices, eq(invoices.id, couponRedemptions.invoiceId))
    .where(inArray(couponRedemptions.couponId, couponIds))
    .orderBy(desc(couponRedemptions.redeemedAt), desc(couponRedemptions.id));

  // تاريخُ الاستبدالات المُلغاة من سجلّ الأثر: صفوفُ REVERSE لتحرير الكوبون تحمل حمولةَ الاسترداد
  // المحذوف (couponId · invoiceId · redeemedAt · discountAmount). أحدثُها أوّلاً (id تنازليّاً).
  const couponIdList = sql.join(couponIds.map((id) => sql`${id}`), sql`, `);
  const reversedRedemptions = await tx
    .select({
      couponId: sql<number>`CAST(JSON_UNQUOTE(JSON_EXTRACT(${documentEffects.payloadJson}, '$.couponId')) AS UNSIGNED)`,
      invoiceId: documentEffects.documentId,
      redeemedAt: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${documentEffects.payloadJson}, '$.redeemedAt'))`,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
    })
    .from(documentEffects)
    .innerJoin(invoices, eq(invoices.id, documentEffects.documentId))
    .where(
      and(
        eq(documentEffects.documentType, "INVOICE"),
        eq(documentEffects.effectKind, "COUPON"),
        eq(documentEffects.phase, "REVERSE"),
        sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${documentEffects.payloadJson}, '$.couponId')) AS UNSIGNED) IN (${couponIdList})`,
      ),
    )
    .orderBy(desc(documentEffects.id));

  const result = new Map<number, IssuedCouponDetail>();
  for (const row of rows) {
    const custInfo = row.customerId == null ? null : customerMap.get(row.customerId);
    result.set(row.id, {
      assignedCustomerName: custInfo?.name ?? null,
      assignedCustomerPhone: custInfo?.phone ?? null,
      redeemedDiscount: "0.00",
      lastInvoiceId: null,
      lastInvoiceNumber: null,
      lastInvoiceTotal: null,
      lastInvoiceStatus: null,
      lastRedeemedAt: null,
      reversedRedemptionCount: 0,
      lastReversedInvoiceId: null,
      lastReversedInvoiceNumber: null,
      lastReversedInvoiceStatus: null,
      lastReversedRedeemedAt: null,
    });
  }
  for (const redemption of redemptions) {
    const couponId = Number(redemption.couponId);
    const current = result.get(couponId)!;
    const first = current.lastInvoiceId == null;
    result.set(couponId, {
      ...current,
      redeemedDiscount: toDbMoney(money(current.redeemedDiscount).plus(redemption.discountAmount)),
      lastInvoiceId: first ? Number(redemption.invoiceId) : current.lastInvoiceId,
      lastInvoiceNumber: first ? redemption.invoiceNumber : current.lastInvoiceNumber,
      lastInvoiceTotal: first ? String(redemption.invoiceTotal) : current.lastInvoiceTotal,
      lastInvoiceStatus: first ? redemption.invoiceStatus : current.lastInvoiceStatus,
      lastRedeemedAt: first ? new Date(redemption.redeemedAt) : current.lastRedeemedAt,
    });
  }
  for (const reversed of reversedRedemptions) {
    const couponId = Number(reversed.couponId);
    const current = result.get(couponId);
    if (!current) continue; // كوبونٌ خارج الصفحة الحاليّة
    const first = current.reversedRedemptionCount === 0; // أحدثُها أوّلاً (id تنازليّاً)
    result.set(couponId, {
      ...current,
      reversedRedemptionCount: current.reversedRedemptionCount + 1,
      lastReversedInvoiceId: first ? Number(reversed.invoiceId) : current.lastReversedInvoiceId,
      lastReversedInvoiceNumber: first ? reversed.invoiceNumber : current.lastReversedInvoiceNumber,
      lastReversedInvoiceStatus: first ? reversed.invoiceStatus : current.lastReversedInvoiceStatus,
      lastReversedRedeemedAt: first && reversed.redeemedAt ? new Date(reversed.redeemedAt) : current.lastReversedRedeemedAt,
    });
  }
  return result;
}

export interface IssueBounceBackInput {
  branchId: number;
  customerId?: number | null;
  invoiceId?: number | null;
  invoiceTotal: Decimal;
  customerTier?: PriceTier | null;
}

export interface BounceBackCouponResult {
  code: string;
  headline: string;
  discountText: string;
  minSpendText?: string | null;
  validToText: string;
}

/**
 * إصدار قسيمة عودة تلقائية (Bounce-Back Coupon) مع فواتير الكاشير
 * إذا كانت الفاتورة تستوفي شرط الحد الأدنى وتطابق برنامج عودة نشط، مع مطابقة فئة تسعير العميل.
 */
export async function issueBounceBackCouponTx(
  tx: Tx,
  input: IssueBounceBackInput,
): Promise<BounceBackCouponResult | null> {
  const today = baghdadToday();
  const candidates = await tx
    .select({
      id: couponPrograms.id,
      name: couponPrograms.name,
      codePrefix: couponPrograms.codePrefix,
      validTo: couponPrograms.validTo,
      designJson: couponPrograms.designJson,
      promotionId: couponPrograms.promotionId,
      branchId: couponPrograms.branchId,
      customerTier: promotions.customerTier,
      promoType: promotions.type,
      promoPercent: promotions.discountPercent,
      promoAmount: promotions.discountAmount,
      promoFixedPrice: promotions.fixedPrice,
      promoBundlePrice: promotions.bundlePrice,
      promoBundleMode: promotions.bundleMode,
      promoPickCount: promotions.bundleQuantity,
      promoBuyQuantity: promotions.bogoBuyQuantity,
      promoGetQuantity: promotions.bogoGetQuantity,
      promoGetDiscountPercent: promotions.bogoGetDiscountPercent,
      promoTierMode: promotions.tieredMode,
      promoMaxDiscount: promotions.maxDiscountAmount,
      promoMinSpend: promotions.minOrderSpend,
    })
    .from(couponPrograms)
    .innerJoin(promotions, eq(couponPrograms.promotionId, promotions.id))
    .leftJoin(
      crmCampaigns,
      eq(
        sql`COALESCE(${couponPrograms.campaignId}, ${promotions.campaignId})`,
        crmCampaigns.id,
      ),
    )
    .where(and(
      eq(couponPrograms.status, "ACTIVE"),
      or(
        isNull(sql`COALESCE(${couponPrograms.campaignId}, ${promotions.campaignId})`),
        and(
          eq(crmCampaigns.status, "ACTIVE"),
          or(isNull(crmCampaigns.startsOn), sql`${crmCampaigns.startsOn} <= ${today}`),
          or(isNull(crmCampaigns.endsOn), sql`${crmCampaigns.endsOn} >= ${today}`),
        ),
      ),
      or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, input.branchId)),
      sql`${couponPrograms.validFrom} <= ${today}`,
      or(isNull(couponPrograms.validTo), sql`${couponPrograms.validTo} >= ${today}`),
      sql`JSON_EXTRACT(${couponPrograms.designJson}, '$.isAutoBounceBack') = true`,
      eq(promotions.isActive, true),
      eq(promotions.applicationMode, "COUPON"),
      or(isNull(promotions.branchId), eq(promotions.branchId, input.branchId)),
      input.customerTier
        ? or(isNull(promotions.customerTier), eq(promotions.customerTier, input.customerTier))
        : isNull(promotions.customerTier),
      sql`${promotions.effectiveFrom} <= ${today}`,
      or(isNull(promotions.effectiveTo), sql`${promotions.effectiveTo} >= ${today}`),
    ))
    .orderBy(desc(couponPrograms.branchId), desc(couponPrograms.id))
    .limit(10)
    .for("update");

  if (!candidates.length) return null;

  let matchedProgram: (typeof candidates)[number] | null = null;
  let matchedMeta: PromotionDesignMeta | null = null;

  for (const prog of candidates) {
    const meta = (prog.designJson ?? {}) as PromotionDesignMeta;
    if (!meta.isAutoBounceBack) continue;

    if (!isDayActive(today, meta.activeDays)) continue;

    const minInvoice = meta.autoBounceBackMinInvoice ? money(meta.autoBounceBackMinInvoice) : money(0);
    if (input.invoiceTotal.lt(minInvoice)) continue;

    matchedProgram = prog;
    matchedMeta = meta;
    break;
  }

  if (!matchedProgram || !matchedMeta) return null;

  const prefix = matchedMeta.bounceBackPrefix?.trim() || matchedProgram.codePrefix || "NEXT";
  const safePrefix = prefix.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "NEXT";
  const token = randomBytes(5).toString("hex").toUpperCase();
  const code = `${safePrefix}-${token.slice(0, 5)}-${token.slice(5)}`;
  const codeHash = hashCouponCode(code);
  const issuedAt = new Date();

  await tx.insert(coupons).values({
    programId: matchedProgram.id,
    customerId: input.customerId ?? null,
    issuedByInvoiceId: input.invoiceId ?? null,
    code,
    codeHash,
    status: "ACTIVE",
    issuedAt,
  });

  let discountText = formatPromotionSummary({
    type: matchedProgram.promoType,
    discountPercent: matchedProgram.promoPercent,
    discountAmount: matchedProgram.promoAmount,
    fixedPrice: matchedProgram.promoFixedPrice,
    bundlePrice: matchedProgram.promoBundlePrice,
    bundleMode: matchedProgram.promoBundleMode,
    pickCount: matchedProgram.promoPickCount,
    buyQuantity: matchedProgram.promoBuyQuantity,
    getQuantity: matchedProgram.promoGetQuantity,
    getDiscountPercent: matchedProgram.promoGetDiscountPercent,
    tierMode: matchedProgram.promoTierMode,
  });
  if (matchedProgram.promoType === "PERCENT" && matchedProgram.promoMaxDiscount && money(matchedProgram.promoMaxDiscount).gt(0)) {
    discountText += ` (بسقف ${Number(matchedProgram.promoMaxDiscount).toLocaleString("en-US")} د.ع)`;
  }

  let minSpendText: string | null = null;
  if (matchedProgram.promoMinSpend && money(matchedProgram.promoMinSpend).gt(0)) {
    minSpendText = `للطلبات بقيمة ${Number(matchedProgram.promoMinSpend).toLocaleString("en-US")} د.ع فأكثر`;
  }

  const baghdadYmd = (dt: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Baghdad",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(dt);
  let validToText = "";
  if (matchedMeta.bounceBackValidityDays && matchedMeta.bounceBackValidityDays > 0) {
    const validUntilDate = new Date(Date.now() + matchedMeta.bounceBackValidityDays * 24 * 60 * 60 * 1000);
    const validUntilYmd = baghdadYmd(validUntilDate);
    validToText = `صالح لمدة ${matchedMeta.bounceBackValidityDays} يوماً (حتى ${validUntilYmd})`;
  } else if (matchedProgram.validTo) {
    const validUntilYmd = baghdadYmd(new Date(matchedProgram.validTo));
    validToText = `صالح لغاية ${validUntilYmd}`;
  } else {
    validToText = "صالح حتى إشعار آخر";
  }

  return {
    code,
    headline: matchedMeta.bounceBackHeadline?.trim() || "قسيمة هدية لزيارتك القادمة",
    discountText,
    minSpendText,
    validToText,
  };
}

/**
 * A3 (PR #6 / 0449): إبطال أي قسائم عودة تلقائية (Bounce-Back) أصدرتها فاتورة أُلغيت أو أُرجعت بالكامل،
 * شريطة أن تكون القسيمة لا تزال نشطة ولم تُستبدل بعد (redemptionCount = 0).
 */
export async function voidUnusedCouponsIssuedByInvoiceTx(
  tx: Tx,
  invoiceId: number,
): Promise<number> {
  if (!Number.isInteger(invoiceId) || invoiceId <= 0) return 0;
  const rows = await tx
    .select({ id: coupons.id })
    .from(coupons)
    .where(
      and(
        eq(coupons.issuedByInvoiceId, invoiceId),
        eq(coupons.status, "ACTIVE"),
        eq(coupons.redemptionCount, 0),
      ),
    )
    .for("update");
  if (rows.length === 0) return 0;
  const ids = rows.map((r) => Number(r.id));
  await tx
    .update(coupons)
    .set({ status: "VOID", voidedAt: new Date() })
    .where(inArray(coupons.id, ids));
  return ids.length;
}

