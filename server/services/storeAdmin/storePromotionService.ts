/**
 * storePromotionService — «العروض» في لوحة hPanel: عروض/خصومات المتجر الإلكتروني.
 *
 * يعيد استخدام محرّك العروض v2 (salesPromotionService) بلا ازدواج منطق: العرض المتجريّ = عرضٌ
 * على **فرع المتجر** بفئة **RETAIL** (زبائن المتجر مفرد) ⇒ يظهر تلقائياً في `storefrontOffers`
 * ويُطبَّق على أسعار الكتالوج عبر `applyStorefrontPromotions` (نفس نافذة اليوم المحلي ببغداد).
 *
 * أمان (منع IDOR عبر القنوات): المدير من لوحة المتجر يُنشئ عروضاً متجرية فقط، ولا يُعطّل إلا
 * العروض المملوكة للمتجر (branch=فرع المتجر ∧ tier=RETAIL) — لا يمسّ عروض الكاشير/الجملة/العامّة
 * وإن ظهرت في القائمة (تُعرض للسياق فقط، بعلامة «عامّ» وبلا زرّ تعطيل).
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { formatPromotionSummary, isPromotionChannelActive, type PromotionType } from "@shared/promotionEngine";
import { isPromotionActiveOnDay } from "@shared/promotionScheduling";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { promotionTargets, promotions } from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import {
  createPromotion,
  deactivatePromotion,
  reactivatePromotion,
  updatePromotion,
  type CreatePromotionInput,
  type UpdatePromotionInput,
} from "../salesPromotionService";

const RETAIL = "RETAIL" as const;

/** يُطبّع عمود DATE (قد يعود Date أو نصّاً) إلى YYYY-MM-DD بمكوّنات UTC (DATE بلا زمن ⇒ لا انزلاق). */
function toYmd(v: unknown): string {
  if (v instanceof Date) {
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, "0")}-${String(v.getUTCDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
}

export interface StorePromotionRow {
  id: number;
  name: string;
  description: string | null;
  type: PromotionType;
  summary: string;
  channel: string;
  discountPercent: string;
  discountAmount: string;
  fixedPrice: string | null;
  scope: "ALL" | "CATEGORIES" | "PRODUCTS";
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo: string | null;
  minLineAmount: string;
  priority: number;
  isActive: boolean;
  /** نشِطٌ وضمن نافذة التاريخ اليوم ⇒ ظاهرٌ فعلاً للزبائن الآن. */
  liveNow: boolean;
  /** مملوكٌ للمتجر (فرع المتجر ∧ RETAIL) ⇒ قابلٌ للتعطيل من هنا. غيرُه = «عامّ» للعرض فقط. */
  storeOwned: boolean;
  customerTier: string | null;
  hasComplexTargets: boolean;
  targetCount: number;
  targets: Array<{ targetType: "CATEGORY" | "PRODUCT"; targetId: number }>;
}

/** العروض ذات الصلة بالمتجر: فرع المتجر (أو عامّ NULL) وفئة RETAIL (أو كل الفئات NULL). */
export async function listStorePromotions(input: {
  branchId: number;
  includeInactive?: boolean;
  todayYmd: string;
}): Promise<StorePromotionRow[]> {
  const db = getDb();
  if (!db) return [];
  const conds = [
    or(isNull(promotions.branchId), eq(promotions.branchId, input.branchId))!,
    or(isNull(promotions.customerTier), eq(promotions.customerTier, RETAIL))!,
  ];
  if (!input.includeInactive) conds.push(eq(promotions.isActive, true));

  const rows = await db
    .select()
    .from(promotions)
    .where(and(...conds))
    .orderBy(desc(promotions.priority), desc(promotions.id));

  const ids = rows.map((r) => Number(r.id));
  const tgts = ids.length
    ? await db
        .select({
          promotionId: promotionTargets.promotionId,
          categoryId: promotionTargets.categoryId,
          productId: promotionTargets.productId,
          variantId: promotionTargets.variantId,
          productUnitId: promotionTargets.productUnitId,
        })
        .from(promotionTargets)
        .where(inArray(promotionTargets.promotionId, ids))
    : [];
  const targetsByPromo = new Map<number, Array<{ targetType: "CATEGORY" | "PRODUCT"; targetId: number }>>();
  const totalTargetCountByPromo = new Map<number, number>();
  const complexTargetByPromo = new Map<number, boolean>();
  for (const t of tgts) {
    const pid = Number(t.promotionId);
    totalTargetCountByPromo.set(pid, (totalTargetCountByPromo.get(pid) ?? 0) + 1);
    if (t.variantId != null || t.productUnitId != null) {
      complexTargetByPromo.set(pid, true);
    }
    const list = targetsByPromo.get(pid) ?? [];
    if (t.categoryId != null && t.variantId == null && t.productUnitId == null) {
      list.push({
        targetType: "CATEGORY",
        targetId: Number(t.categoryId),
      });
    } else if (t.productId != null && t.variantId == null && t.productUnitId == null) {
      list.push({
        targetType: "PRODUCT",
        targetId: Number(t.productId),
      });
    }
    targetsByPromo.set(pid, list);
  }

  return rows.map((r) => {
    const from = toYmd(r.effectiveFrom);
    const to = r.effectiveTo == null ? null : toYmd(r.effectiveTo);
    const isActive = !!r.isActive;
    const promoTargets = targetsByPromo.get(Number(r.id)) ?? [];
    const resolvedChannel =
      r.channel === "POS_ONLY" || r.channel === "STORE_ONLY"
        ? r.channel
        : r.isStoreManaged
        ? "STORE_ONLY"
        : "ALL";
    const activeToday = isPromotionActiveOnDay(Array.isArray(r.activeDays) ? r.activeDays : null, input.todayYmd);
    const storeChannelOk = isPromotionChannelActive(resolvedChannel, "STORE");
    return {
      id: Number(r.id),
      name: r.name,
      description: r.description ?? null,
      type: r.type as PromotionType,
      summary: formatPromotionSummary({
        type: r.type as PromotionType,
        discountPercent: r.discountPercent,
        discountAmount: r.discountAmount,
        fixedPrice: r.fixedPrice,
        bundlePrice: r.bundlePrice,
        bundleMode: (r.bundleMode as "ALL_REQUIRED" | "PICK_ANY_N" | null) ?? null,
        bundleQuantity: r.bundleQuantity,
        bogoBuyQuantity: r.bogoBuyQuantity,
        bogoGetQuantity: r.bogoGetQuantity,
        bogoGetDiscountPercent: r.bogoGetDiscountPercent,
      }),
      channel: resolvedChannel,
      discountPercent: String(r.discountPercent ?? "0"),
      discountAmount: String(r.discountAmount ?? "0"),
      fixedPrice: r.fixedPrice != null ? String(r.fixedPrice) : null,
      scope: r.scope as "ALL" | "CATEGORIES" | "PRODUCTS",
      effectiveFrom: from,
      effectiveTo: to,
      minLineAmount: String(r.minLineAmount ?? "0"),
      priority: Number(r.priority ?? 0),
      isActive,
      liveNow:
        isActive &&
        r.applicationMode === "AUTO" &&
        storeChannelOk &&
        activeToday &&
        from <= input.todayYmd &&
        (to == null || to >= input.todayYmd),
      // 0073: الملكية بعلامة القناة الصريحة (isStoreManaged) لا بـbranch+tier — لأن عرض كاشير
      // RETAIL@فرع-المتجر يتطابق مع عرض المتجر في هذين، فيتعذّر التمييز بهما (مراجعة عدائية ١٣/٧).
      storeOwned: !!r.isStoreManaged,
      customerTier: r.customerTier ?? null,
      hasComplexTargets: Boolean(
        complexTargetByPromo.get(Number(r.id)) ||
          r.customerTier !== RETAIL ||
          (r.type !== "PERCENT" && r.type !== "AMOUNT" && r.type !== "FIXED_PRICE"),
      ),
      targetCount: totalTargetCountByPromo.get(Number(r.id)) ?? promoTargets.length,
      targets: promoTargets,
    };
  });
}

/** إنشاء عرض متجريّ: يفرض RETAIL + فرع المتجر + isStoreManaged (أونلاين فقط، يظهر في المتجر). */
export async function createStorePromotion(
  tx: Tx,
  input: Omit<CreatePromotionInput, "customerTier" | "branchId" | "isStoreManaged">,
  actorUserId: number,
  storeBranchId: number,
): Promise<number> {
  return createPromotion(tx, { ...input, customerTier: RETAIL, branchId: storeBranchId, isStoreManaged: true }, actorUserId);
}

/** تعطيل عرضٍ متجريّ — يرفض ما ليس عرضَ متجرٍ (isStoreManaged) منعاً لتعطيل عروض الكاشير/الإدارة عبر القناة. */
export async function deactivateStorePromotion(tx: Tx, promotionId: number, expectedBranchId: number): Promise<void> {
  const p = (
    await tx
      .select({ id: promotions.id, branchId: promotions.branchId, isStoreManaged: promotions.isStoreManaged })
      .from(promotions)
      .where(eq(promotions.id, promotionId))
      .for("update")
      .limit(1)
  )[0];
  if (!p) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر تعطيل العرض",
        why: `العرض الترويجي رقم ${promotionId} غير موجود في النظام`,
        doThis: "تحقق من صحة معرف العرض أو قم بتحديث قائمة العروض",
      }),
    });
  }
  if (!p.isStoreManaged) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية غير كافية لتعطيل العرض",
        why: "هذا العرض ليس من عروض المتجر الإلكتروني ويُدار مركزياً من إدارة المبيعات",
        doThis: "تواصل مع الإدارة العامة أو مدير المبيعات لإيقاف العرض من شاشة العروض العامة",
      }),
    });
  }
  if (p.branchId == null || Number(p.branchId) !== Number(expectedBranchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية فرع غير متطابقة",
        why: `العرض مسند إلى الفرع رقم ${p.branchId ?? 0} بينما فرع المتجر الحالي هو ${expectedBranchId}`,
        doThis: "تأكد من اختيار الفرع الصحيح أو عدّل العرض من الفرع المالك له",
      }),
    });
  }
  await deactivatePromotion(tx, promotionId);
}

/** إعادة تفعيل عرضٍ متجريّ — يرفض ما ليس عرضَ متجرٍ (isStoreManaged). */
export async function reactivateStorePromotion(tx: Tx, promotionId: number, expectedBranchId: number): Promise<void> {
  const p = (
    await tx
      .select({ id: promotions.id, branchId: promotions.branchId, isStoreManaged: promotions.isStoreManaged })
      .from(promotions)
      .where(eq(promotions.id, promotionId))
      .for("update")
      .limit(1)
  )[0];
  if (!p) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر تفعيل العرض",
        why: `العرض الترويجي رقم ${promotionId} غير موجود في النظام`,
        doThis: "تحقق من صحة معرف العرض أو قم بتحديث قائمة العروض",
      }),
    });
  }
  if (!p.isStoreManaged) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية غير كافية لتفعيل العرض",
        why: "هذا العرض ليس من عروض المتجر الإلكتروني ويُدار مركزياً من إدارة المبيعات",
        doThis: "تواصل مع الإدارة العامة أو مدير المبيعات لتفعيل العرض من شاشة العروض العامة",
      }),
    });
  }
  if (p.branchId == null || Number(p.branchId) !== Number(expectedBranchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية فرع غير متطابقة",
        why: `العرض مسند إلى الفرع رقم ${p.branchId ?? 0} بينما فرع المتجر الحالي هو ${expectedBranchId}`,
        doThis: "تأكد من اختيار الفرع الصحيح أو قم بتفعيل العرض من الفرع المالك له",
      }),
    });
  }
  await reactivatePromotion(tx, promotionId);
}

/** تعديل عرضٍ متجريّ: يفرض RETAIL + فرع المتجر + isStoreManaged ويمنع تعديل عروض الكاشير/الإدارة عبر القناة. */
export async function updateStorePromotion(
  tx: Tx,
  input: Omit<UpdatePromotionInput, "customerTier" | "branchId" | "isStoreManaged">,
  actorUserId: number,
  expectedBranchId: number,
): Promise<number> {
  const p = (
    await tx
      .select({
        id: promotions.id,
        branchId: promotions.branchId,
        isStoreManaged: promotions.isStoreManaged,
        customerTier: promotions.customerTier,
        type: promotions.type,
      })
      .from(promotions)
      .where(eq(promotions.id, input.id))
      .for("update")
      .limit(1)
  )[0];
  if (!p) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر تعديل العرض",
        why: `العرض الترويجي رقم ${input.id} غير موجود في النظام`,
        doThis: "تحقق من صحة معرف العرض أو قم بتحديث قائمة العروض",
      }),
    });
  }
  if (!p.isStoreManaged) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية غير كافية لتعديل العرض",
        why: "هذا العرض ليس من عروض المتجر الإلكتروني ويُدار مركزياً من إدارة المبيعات",
        doThis: "تواصل مع الإدارة العامة أو مدير المبيعات لتعديل العرض من شاشة العروض العامة",
      }),
    });
  }
  if (p.branchId == null || Number(p.branchId) !== Number(expectedBranchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "صلاحية فرع غير متطابقة",
        why: `العرض مسند إلى الفرع رقم ${p.branchId ?? 0} بينما فرع المتجر الحالي هو ${expectedBranchId}`,
        doThis: "تأكد من اختيار الفرع الصحيح أو قم بتعديل العرض من الفرع المالك له",
      }),
    });
  }
  const existingTargets = await tx
    .select({
      variantId: promotionTargets.variantId,
      productUnitId: promotionTargets.productUnitId,
    })
    .from(promotionTargets)
    .where(eq(promotionTargets.promotionId, input.id));
  const hasAdvancedTargets = existingTargets.some(
    (t) => t.variantId != null || t.productUnitId != null,
  );
  if (
    hasAdvancedTargets ||
    p.customerTier !== RETAIL ||
    (p.type !== "PERCENT" && p.type !== "AMOUNT" && p.type !== "FIXED_PRICE")
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تعديل هذا العرض من شاشة عروض المتجر المبسطة",
        why: "العرض يستخدم أهداف متغيرات أو وحدات بيع محددة أو شريحة عملاء مخصصة قد تتلف عند التعديل المبسط",
        doThis: "افتح العرض في محرر العروض والتخفيضات المتقدم (/crm?tab=offers) لتعديله بأمان",
      }),
    });
  }
  return updatePromotion(
    tx,
    {
      ...input,
      customerTier: (p.customerTier as typeof RETAIL | null) ?? null,
      branchId: expectedBranchId,
      isStoreManaged: true,
    },
    actorUserId,
  );
}

