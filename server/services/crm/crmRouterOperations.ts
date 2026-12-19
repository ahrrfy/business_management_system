import { randomBytes, createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { appErrorMessage } from "../../../shared/errors";
import { formatActiveDays, type PromotionDesignMeta } from "../../../shared/promotionScheduling";
import { evaluateCartPromotions, formatPromotionSummary } from "../../../shared/promotionEngine";
import { generateCouponsStandalonePdf, type CouponPdfItem } from "../couponPdfService";
import {
  auditLogs,
  couponPrograms,
  couponRedemptions,
  coupons,
  crmCampaigns,
  productUnits,
  productVariants,
  products,
  promotions,
  promotionTargets,
  storeSettings,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAudit, logAuditTx, type AuditMetadata } from "../auditService";
import {
  assertBelowCostTargets,
  getProductCategoryIds,
  loadPromotionRuleSnapshot,
  snapshotToEngineRules,
} from "../salesPromotionService";
import { canCrossBranches } from "../../lib/branchAuthority";
import {
  loadCurrentOperationalAuthorityTx,
  type CurrentOperationalAuthority,
} from "../authorization/currentOperationalAuthority";
import {
  loadCouponProgramPerformance,
  loadIssuedCouponDetails,
  lockCouponForSale,
} from "../couponService";
import { escapeLike } from "../../lib/sqlLike";
import { money, round2, toDbMoney } from "../money";
import { requireDb, withTx } from "../tx";

export type CrmActor = {
  id: number;
  role: string;
  branchId?: number | null;
  isOwner?: boolean;
  audit: AuditMetadata;
};

export type CampaignStatus =
  | "DRAFT"
  | "REVIEW"
  | "APPROVED"
  | "SCHEDULED"
  | "ACTIVE"
  | "PAUSED"
  | "ENDED";

export type ProgramStatus = "DRAFT" | "ACTIVE" | "PAUSED" | "ENDED";

function ownBranch(actor: CrmActor, requested?: number | null): number | null {
  if (canCrossBranches(actor)) return requested ?? null;
  const branchId = actor.branchId == null ? null : Number(actor.branchId);
  if (branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يوجد فرع مسند للمستخدم",
        why: "ادارة الحملات والكوبونات لغير الادارة العليا تتطلب فرعا مسندا",
        doThis: "اطلب من مدير النظام اسناد فرع لحسابك ثم اعد المحاولة",
      }),
    });
  }
  if (requested != null && Number(requested) !== branchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يمكن ادارة حملة او كوبون لفرع اخر",
        why: "صلاحيتك مقيدة بفرعك التشغيلي المسند",
        doThis: "اختر فرعك الحالي او راجع مدير النظام",
      }),
    });
  }
  return branchId;
}

function visibleBranch(actor: CrmActor) {
  if (canCrossBranches(actor)) return undefined;
  const branchId = ownBranch(actor);
  return or(isNull(crmCampaigns.branchId), eq(crmCampaigns.branchId, branchId!));
}

function assertCouponDiscountWithinCaps(
  authority: CurrentOperationalAuthority,
  opts: {
    type: string;
    discountPercent?: string | null;
    discountAmount?: string | null;
    maxDiscountAmount?: string | null;
  },
): void {
  if (authority.isOwner) return;
  if (opts.type === "PERCENT") {
    const pct = money(opts.discountPercent ?? "0");
    if (authority.caps.maxDiscountPercent !== null) {
      const maxPct = new Decimal(authority.caps.maxDiscountPercent);
      if (pct.gt(maxPct)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "نسبة خصم الكوبون تتجاوز سقف صلاحيتك",
            why: `نسبة الخصم المطلوبة (${pct.toFixed(2)}%) تتجاوز الحد الاقصى المسموح لحسابك (${maxPct.toFixed(2)}%)`,
            doThis: "قلل نسبة الخصم ضمن سقف صلاحيتك او اطلب من المدير الاعلى انشاء البرنامج",
          }),
        });
      }
    }
    if (authority.caps.maxDiscountAmountIqd !== null) {
      const capAmt = money(authority.caps.maxDiscountAmountIqd);
      if (!opts.maxDiscountAmount || money(opts.maxDiscountAmount).lte(0) || money(opts.maxDiscountAmount).gt(capAmt)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "سقف خصم الكوبون يتجاوز السقف المالي المسموح لحسابك",
            why: `اقصى مبلغ خصم مسموح لحسابك هو ${capAmt.toFixed(2)} د.ع ويجب تثبيته كسقف للكوبون النسبي`,
            doThis: "اضبط سقف الخصم الاقصى بما لا يتجاوز صلاحيتك المالية او اطلب اعتماد المدير الاعلى",
          }),
        });
      }
    }
  } else if (opts.type === "AMOUNT" && authority.caps.maxDiscountAmountIqd !== null) {
    const amt = money(opts.discountAmount ?? "0");
    const capAmt = money(authority.caps.maxDiscountAmountIqd);
    if (amt.gt(capAmt)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "مبلغ خصم الكوبون يتجاوز السقف المالي لحسابك",
          why: `قيمة الخصم المطلوبة (${amt.toFixed(2)} د.ع) تتجاوز الحد الاقصى المسموح لحسابك (${capAmt.toFixed(2)} د.ع)`,
          doThis: "قلل مبلغ الخصم ضمن سقف صلاحيتك او اطلب من المدير الاعلى انشاء البرنامج",
        }),
      });
    }
  }
}

export function normalizeCode(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

export function codeHash(code: string): string {
  return createHash("sha256").update(normalizeCode(code), "utf8").digest("hex");
}

function makeCode(prefix: string): string {
  const safePrefix = prefix.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "CRM";
  const token = randomBytes(5).toString("hex").toUpperCase();
  return `${safePrefix}-${token.slice(0, 5)}-${token.slice(5)}`;
}

function campaignTransitionAllowed(from: string, to: string): boolean {
  const allowed: Record<string, string[]> = {
    DRAFT: ["REVIEW", "ENDED"],
    REVIEW: ["DRAFT", "APPROVED", "ENDED"],
    APPROVED: ["SCHEDULED", "ACTIVE", "ENDED"],
    SCHEDULED: ["ACTIVE", "PAUSED", "ENDED"],
    ACTIVE: ["PAUSED", "ENDED"],
    PAUSED: ["ACTIVE", "ENDED"],
    ENDED: [],
  };
  return allowed[from]?.includes(to) ?? false;
}

async function getCampaignForWrite(tx: Tx, id: number, actor: CrmActor) {
  const campaign = (await tx.select().from(crmCampaigns).where(eq(crmCampaigns.id, id)).limit(1))[0];
  if (!campaign) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الحملة غير موجودة",
        why: `لم يتم العثور على الحملة رقم ${id}`,
        doThis: "تأكد من اختيار حملة صالحة من قائمة الحملات ثم أعد المحاولة",
      }),
    });
  }
  if (actor.role !== "admin" && Number(campaign.branchId) !== ownBranch(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "الحملة لا تتبع فرعك",
        why: "صلاحيتك مقيدة بحملات فرعك التشغيلي المسند فقط",
        doThis: "اختر حملة تابعة لفرعك الحالي أو راجع الإدارة العليا",
      }),
    });
  }
  return campaign;
}

export async function getCrmDashboard(actor: CrmActor) {
  const db = requireDb();
  const branchId = actor.role === "admin" ? null : ownBranch(actor);
  const campaignWhere = branchId == null ? undefined : or(isNull(crmCampaigns.branchId), eq(crmCampaigns.branchId, branchId));
  const programWhere = branchId == null ? undefined : or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, branchId));
  const [campaignStats, programStats, redemptionStats] = await Promise.all([
    db.select({ total: sql<number>`count(*)`, active: sql<number>`sum(${crmCampaigns.status} = 'ACTIVE')` }).from(crmCampaigns).where(campaignWhere),
    db.select({ total: sql<number>`count(*)`, active: sql<number>`sum(${couponPrograms.status} = 'ACTIVE')` }).from(couponPrograms).where(programWhere),
    db.select({ total: sql<number>`count(*)`, discount: sql<string>`coalesce(sum(${couponRedemptions.discountAmount}), 0)` }).from(couponRedemptions)
      .where(branchId == null ? undefined : eq(couponRedemptions.branchId, branchId)),
  ]);
  return {
    campaigns: { total: Number(campaignStats[0]?.total ?? 0), active: Number(campaignStats[0]?.active ?? 0) },
    couponPrograms: { total: Number(programStats[0]?.total ?? 0), active: Number(programStats[0]?.active ?? 0) },
    redemptions: { total: Number(redemptionStats[0]?.total ?? 0), discount: String(redemptionStats[0]?.discount ?? "0") },
  };
}

export async function listCrmCampaigns(actor: CrmActor) {
  const rows = await requireDb().select().from(crmCampaigns).where(visibleBranch(actor)).orderBy(desc(crmCampaigns.id));
  return rows.map((row) => ({ ...row, id: Number(row.id), branchId: row.branchId == null ? null : Number(row.branchId) }));
}

export async function createCrmCampaign(
  actor: CrmActor,
  input: {
    name: string;
    objective?: string | null;
    branchId?: number | null;
    startsOn?: string | null;
    endsOn?: string | null;
    ownerUserId?: number | null;
  },
) {
  if (input.startsOn && input.endsOn && input.endsOn < input.startsOn) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ نهاية الحملة أقدم من بدايتها",
        why: `تاريخ النهاية (${input.endsOn}) يسبق تاريخ البداية (${input.startsOn})`,
        doThis: "حدد تاريخ نهاية مساوياً لتاريخ البداية أو لاحقاً له ثم أعد الحفظ",
      }),
    });
  }
  const branchId = ownBranch(actor, input.branchId);
  const campaignId = await withTx(async (tx) =>
    extractInsertId(
      await tx.insert(crmCampaigns).values({
        name: input.name,
        objective: input.objective || null,
        branchId,
        startsOn: input.startsOn ? new Date(input.startsOn) : null,
        endsOn: input.endsOn ? new Date(input.endsOn) : null,
        ownerUserId: input.ownerUserId ?? null,
        createdBy: actor.id,
      }),
    ),
  );
  await logAudit(actor.audit, {
    action: "crm.campaign.create",
    entityType: "crmCampaign",
    entityId: campaignId,
    newValue: { ...input, branchId },
  });
  return { campaignId };
}

export async function updateCrmCampaign(
  actor: CrmActor,
  input: {
    id: number;
    name: string;
    objective?: string | null;
    startsOn?: string | null;
    endsOn?: string | null;
  },
) {
  if (input.startsOn && input.endsOn && input.endsOn < input.startsOn) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ نهاية الحملة أقدم من بدايتها",
        why: `تاريخ النهاية (${input.endsOn}) يسبق تاريخ البداية (${input.startsOn})`,
        doThis: "حدد تاريخ نهاية مساوياً لتاريخ البداية أو لاحقاً له ثم أعد الحفظ",
      }),
    });
  }
  const previous = await withTx(async (tx) => {
    const campaign = await getCampaignForWrite(tx, input.id, actor);
    if (campaign.status === "ENDED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن تعديل حملة منتهية",
          why: "الحملة أُنهيت نهائياً وأُقفلت بياناتها التخطيطية لأغراض التقارير",
          doThis: "أنشئ حملة جديدة بدلاً من تعديل الحملة المنتهية",
        }),
      });
    }
    await tx
      .update(crmCampaigns)
      .set({
        name: input.name.trim(),
        objective: input.objective?.trim() || null,
        startsOn: input.startsOn ? new Date(input.startsOn) : null,
        endsOn: input.endsOn ? new Date(input.endsOn) : null,
      })
      .where(eq(crmCampaigns.id, input.id));
    return {
      name: campaign.name,
      objective: campaign.objective,
      startsOn: campaign.startsOn,
      endsOn: campaign.endsOn,
    };
  });
  await logAudit(actor.audit, {
    action: "crm.campaign.update",
    entityType: "crmCampaign",
    entityId: input.id,
    oldValue: previous,
    newValue: {
      name: input.name.trim(),
      objective: input.objective?.trim() || null,
      startsOn: input.startsOn ?? null,
      endsOn: input.endsOn ?? null,
    },
  });
  return { ok: true };
}

export async function transitionCrmCampaign(
  actor: CrmActor,
  input: { id: number; status: CampaignStatus },
) {
  const previous = await withTx(async (tx) => {
    const campaign = await getCampaignForWrite(tx, input.id, actor);
    if (campaign.status === input.status) return campaign.status;
    if (!campaignTransitionAllowed(campaign.status, input.status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تغيير حالة الحملة",
          why: `انتقال غير مسموح من ${campaign.status} إلى ${input.status}`,
          doThis: "اتبع تسلسل اعتماد الحملة المسموح به قبل الانتقال إلى هذه الحالة",
        }),
      });
    }
    await tx
      .update(crmCampaigns)
      .set({
        status: input.status,
        approvedBy: input.status === "APPROVED" ? actor.id : campaign.approvedBy,
        approvedAt: input.status === "APPROVED" ? new Date() : campaign.approvedAt,
      })
      .where(eq(crmCampaigns.id, input.id));
    return campaign.status;
  });
  await logAudit(actor.audit, {
    action: "crm.campaign.transition",
    entityType: "crmCampaign",
    entityId: input.id,
    oldValue: { status: previous },
    newValue: { status: input.status },
  });
  return { ok: true };
}

export async function previewCrmCoupon(
  actor: CrmActor,
  input: {
    code: string;
    branchId: number;
    customerId?: number | null;
    customerTier: "RETAIL" | "WHOLESALE" | "GOVERNMENT";
    lines: Array<{
      productId: number;
      variantId: number;
      productUnitId: number;
      unitPrice: string;
      quantity: number;
      hasContractPrice: boolean;
    }>;
  },
) {
  const branchId = ownBranch(actor, input.branchId)!;
  return withTx(async (tx) => {
    const now = new Date();
    const todayYmd = new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const lineSubtotal = input.lines.reduce(
      (sum, line) => sum.add(money(line.unitPrice).mul(line.quantity)),
      money(0),
    );
    const coupon = await lockCouponForSale(
      tx,
      {
        code: input.code,
        branchId,
        customerId: input.customerId ?? null,
        todayYmd,
        subtotal: lineSubtotal,
      },
      { lock: false },
    );
    const unitIds = Array.from(new Set(input.lines.map((line) => line.productUnitId)));
    const unitMetaRows = unitIds.length
      ? await tx
          .select({
            unitId: productUnits.id,
            isBaseUnit: productUnits.isBaseUnit,
            categoryId: products.categoryId,
            isBundle: products.isBundle,
            isService: products.isService,
          })
          .from(productUnits)
          .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
          .innerJoin(products, eq(productVariants.productId, products.id))
          .where(inArray(productUnits.id, unitIds))
      : [];
    const unitMetaById = new Map(
      unitMetaRows.map((m) => [
        Number(m.unitId),
        {
          isBaseUnit: Boolean(m.isBaseUnit),
          categoryId: m.categoryId == null ? null : Number(m.categoryId),
          isBundle: Boolean(m.isBundle),
          isService: Boolean(m.isService),
        },
      ]),
    );
    const categories = await getProductCategoryIds(tx, input.lines.map((line) => line.productId));
    const snapshot = await loadPromotionRuleSnapshot(tx, {
      branchId,
      customerTier: input.customerTier,
      todayYmd,
      includeStoreManaged: false,
      evaluationChannel: "POS",
      requiredApplicationMode: "COUPON",
      specificPromotionId: coupon.promotionId,
    });
    const rules = snapshotToEngineRules(snapshot);
    const evalItems = input.lines.map((line, idx) => {
      const meta = unitMetaById.get(line.productUnitId);
      return {
        lineKey: String(idx),
        productId: line.productId,
        variantId: line.variantId,
        productUnitId: line.productUnitId,
        categoryId: meta?.categoryId ?? categories.get(line.productId) ?? null,
        unitPrice: line.unitPrice,
        quantity: line.quantity,
        isBaseUnit: meta?.isBaseUnit ?? true,
        hasContractPrice: Boolean(line.hasContractPrice),
        isBundle: meta?.isBundle ?? false,
        isGift: false,
        isService: meta?.isService ?? false,
      };
    });
    const evaluated = evaluateCartPromotions(evalItems, rules, {
      branchId,
      customerTier: input.customerTier,
      channel: "POS",
      todayYmd,
    });
    const aggByUnit = new Map<
      number,
      {
        productUnitId: number;
        promotionId: number;
        promotionName: string;
        unitPrice: Decimal;
        quantity: number;
        lineDiscount: Decimal;
      }
    >();
    const lineAllocations: Array<{
      lineIndex: number;
      productUnitId: number;
      promotionId: number;
      promotionName: string;
      promotionDiscountForUnit: string;
      promotionEffectivePrice: string;
      promotionLineDiscount: string;
    }> = [];
    input.lines.forEach((line, idx) => {
      const alloc = evaluated.lineAllocations.get(String(idx));
      if (!alloc || alloc.discountAmount.lte(0)) return;
      const disc = money(alloc.discountAmount.toFixed(2));
      const lineUnitPrice = money(line.unitPrice);
      const lineUnitDisc =
        line.quantity > 0 ? round2(disc.dividedBy(line.quantity)) : money(0);
      const lineEffUnit = Decimal.max(money(0), lineUnitPrice.minus(lineUnitDisc));
      lineAllocations.push({
        lineIndex: idx,
        productUnitId: line.productUnitId,
        promotionId: alloc.promotionId,
        promotionName: alloc.promotionName,
        promotionDiscountForUnit: toDbMoney(lineUnitDisc),
        promotionEffectivePrice: toDbMoney(lineEffUnit),
        promotionLineDiscount: toDbMoney(round2(disc)),
      });
      const prev = aggByUnit.get(line.productUnitId);
      if (prev) {
        prev.quantity += line.quantity;
        prev.lineDiscount = prev.lineDiscount.plus(disc);
      } else {
        aggByUnit.set(line.productUnitId, {
          productUnitId: line.productUnitId,
          promotionId: alloc.promotionId,
          promotionName: alloc.promotionName,
          unitPrice: lineUnitPrice,
          quantity: line.quantity,
          lineDiscount: disc,
        });
      }
    });
    const lines = Array.from(aggByUnit.values()).map((entry) => {
      const unitDisc = round2(entry.lineDiscount.dividedBy(entry.quantity));
      const effUnit = Decimal.max(money(0), entry.unitPrice.minus(unitDisc));
      return {
        productUnitId: entry.productUnitId,
        promotionId: entry.promotionId,
        promotionName: entry.promotionName,
        promotionDiscountForUnit: toDbMoney(unitDisc),
        promotionEffectivePrice: toDbMoney(effUnit),
        promotionLineDiscount: toDbMoney(round2(entry.lineDiscount)),
      };
    });
    const effectiveFreeShipping = Boolean(evaluated.freeShippingPromotion);
    const hasPartialShippingDiscount = money(coupon.shippingDiscountAmount ?? 0).gt(0);
    if (!lines.length && !evaluated.freeShippingPromotion && !hasPartialShippingDiscount) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تطبيق الكوبون",
          why: "الكوبون لا ينطبق على أي صنف من أصناف السلة الحالية أو تعارض مع أسعار تعاقدية",
          doThis: "تحقق من أصناف السلة أو أضف منتجات مشمولة بالعرض",
        }),
      });
    }
    return {
      code: coupon.code,
      programName: coupon.programName,
      lines,
      lineAllocations,
      maxDiscountAmount: coupon.maxDiscountAmount,
      minOrderSpend: coupon.minOrderSpend,
      freeShipping: effectiveFreeShipping,
      freeShippingPromotionName:
        evaluated.freeShippingPromotion?.promotionName ??
        (effectiveFreeShipping ? coupon.programName : null),
      shippingDiscountAmount: coupon.shippingDiscountAmount,
      affiliateName: coupon.affiliateName,
    };
  });
}

export async function listCrmCouponPrograms(actor: CrmActor) {
  const branchId = actor.role === "admin" ? null : ownBranch(actor);
  const rows = await requireDb()
    .select({
      id: couponPrograms.id,
      campaignId: couponPrograms.campaignId,
      promotionId: couponPrograms.promotionId,
      name: couponPrograms.name,
      status: couponPrograms.status,
      branchId: couponPrograms.branchId,
      validFrom: couponPrograms.validFrom,
      validTo: couponPrograms.validTo,
      perCouponLimit: couponPrograms.perCouponLimit,
      perCustomerLimit: couponPrograms.perCustomerLimit,
      isFirstOrderSelfService: couponPrograms.isFirstOrderSelfService,
      codePrefix: couponPrograms.codePrefix,
      designJson: couponPrograms.designJson,
      affiliateName: couponPrograms.affiliateName,
      affiliatePhone: couponPrograms.affiliatePhone,
      affiliateCommissionRate: couponPrograms.affiliateCommissionRate,
      createdAt: couponPrograms.createdAt,
      promoName: promotions.name,
      promoType: promotions.type,
      promoDiscountPercent: promotions.discountPercent,
      promoDiscountAmount: promotions.discountAmount,
      promoFixedPrice: promotions.fixedPrice,
      promoBundlePrice: promotions.bundlePrice,
      promoBundleMode: promotions.bundleMode,
      promoPickCount: promotions.bundleQuantity,
      promoBuyQuantity: promotions.bogoBuyQuantity,
      promoGetQuantity: promotions.bogoGetQuantity,
      promoGetDiscountPercent: promotions.bogoGetDiscountPercent,
      promoTierMode: promotions.tieredMode,
      promoChannel: promotions.channel,
      minOrderSpend: promotions.minOrderSpend,
      maxDiscountAmount: promotions.maxDiscountAmount,
      freeShipping: promotions.freeShipping,
      shippingDiscountAmount: promotions.shippingDiscountAmount,
    })
    .from(couponPrograms)
    .leftJoin(promotions, eq(couponPrograms.promotionId, promotions.id))
    .where(branchId == null ? undefined : or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, branchId)))
    .orderBy(desc(couponPrograms.id));
  const performance = await withTx((tx) => loadCouponProgramPerformance(tx, branchId));
  return rows.map((row) => {
    const p = performance.get(Number(row.id));
    const promoSummary = row.promoType
      ? formatPromotionSummary({
          type: row.promoType,
          discountPercent: row.promoDiscountPercent,
          discountAmount: row.promoDiscountAmount,
          fixedPrice: row.promoFixedPrice,
          bundlePrice: row.promoBundlePrice,
          bundleMode: row.promoBundleMode,
          pickCount: row.promoPickCount,
          buyQuantity: row.promoBuyQuantity,
          getQuantity: row.promoGetQuantity,
          getDiscountPercent: row.promoGetDiscountPercent,
          tierMode: row.promoTierMode,
        })
      : "";
    return {
      ...row,
      id: Number(row.id),
      campaignId: row.campaignId == null ? null : Number(row.campaignId),
      promotionId: Number(row.promotionId),
      branchId: row.branchId == null ? null : Number(row.branchId),
      promoSummary,
      minOrderSpend: row.minOrderSpend ?? "0.00",
      maxDiscountAmount: row.maxDiscountAmount ?? null,
      freeShipping: Boolean(row.freeShipping),
      shippingDiscountAmount: row.shippingDiscountAmount ?? "0.00",
      issued: p?.issuedCoupons ?? 0,
      redeemed: p?.invoiceCount ?? 0,
      activeCoupons: p?.activeCoupons ?? 0,
      voidedCoupons: p?.voidedCoupons ?? 0,
      invoiceCount: p?.invoiceCount ?? 0,
      redeemedDiscount: p?.redeemedDiscount ?? "0.00",
      linkedNetSales: p?.linkedNetSales ?? "0.00",
      linkedGrossProfit: p?.linkedGrossProfit ?? "0.00",
      lastRedeemedAt: p?.lastRedeemedAt ?? null,
    };
  });
}

export async function createCrmCouponProgram(
  actor: CrmActor,
  input: {
    campaignId?: number | null;
    promotionId: number;
    name: string;
    branchId?: number | null;
    validFrom: string;
    validTo?: string | null;
    perCouponLimit: number;
    perCustomerLimit: number;
    isFirstOrderSelfService: boolean;
    codePrefix: string;
    design?: PromotionDesignMeta;
    affiliateName?: string;
    affiliatePhone?: string;
    affiliateCommissionRate: string;
  },
) {
  if (input.validTo && input.validTo < input.validFrom) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء الصلاحية غير صالح",
        why: "نهاية الصلاحية تسبق تاريخ البدء",
        doThis: "حدد تاريخ انتهاء لاحقاً لتاريخ البداية أو اتركه فارغاً",
      }),
    });
  }
  if (input.isFirstOrderSelfService && (input.perCustomerLimit !== 1 || input.perCouponLimit !== 1)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر إنشاء برنامج كوبون الطلب الأول",
        why: "هذا البرنامج يجب أن يسمح باستخدام واحد وكوبون واحد للعميل",
        doThis: "اضبط حدي الاستخدام لكل كوبون ولكل عميل على 1 ثم احفظ البرنامج",
      }),
    });
  }
  const branchId = ownBranch(actor, input.branchId);
  const programId = await withTx(async (tx) => {
    const authority = await loadCurrentOperationalAuthorityTx(tx, actor.id);
    const promotion = (await tx.select().from(promotions).where(eq(promotions.id, input.promotionId)).limit(1))[0];
    if (!promotion) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "العرض المرتبط غير موجود",
          why: `لم يتم العثور على العرض الترويجي رقم ${input.promotionId}`,
          doThis: "اختر عرضاً ترويجياً صالحاً بنمط كوبون ثم أعد الحفظ",
        }),
      });
    }
    if (promotion.applicationMode !== "COUPON") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "نمط العرض غير متوافق مع برنامج الكوبونات",
          why: "يجب أن يكون نمط العرض «كوبون» وليس خصماً تلقائياً",
          doThis: "اختر عرضاً مضبوطاً على نمط «كوبون» أو أنشئ عرضاً موحداً جديداً",
        }),
      });
    }
    if (promotion.branchId != null && Number(promotion.branchId) !== branchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "فرع العرض لا يطابق فرع برنامج الكوبونات",
          why: "العرض الترويجي المختار مقيد بفرع مختلف عن فرع البرنامج المطلوب",
          doThis: "اختر عرضاً عاماً لكل الفروع أو عرضاً يطابق فرع البرنامج",
        }),
      });
    }
    assertCouponDiscountWithinCaps(authority, {
      type: promotion.type,
      discountPercent: promotion.discountPercent != null ? String(promotion.discountPercent) : null,
      discountAmount: promotion.discountAmount != null ? String(promotion.discountAmount) : null,
      maxDiscountAmount: promotion.maxDiscountAmount != null ? String(promotion.maxDiscountAmount) : null,
    });
    if (input.campaignId != null) await getCampaignForWrite(tx, input.campaignId, actor);
    return extractInsertId(
      await tx.insert(couponPrograms).values({
        campaignId: input.campaignId ?? promotion.campaignId ?? null,
        promotionId: input.promotionId,
        name: input.name,
        branchId,
        validFrom: new Date(input.validFrom),
        validTo: input.validTo ? new Date(input.validTo) : null,
        perCouponLimit: input.perCouponLimit,
        perCustomerLimit: input.perCustomerLimit,
        isFirstOrderSelfService: input.isFirstOrderSelfService,
        codePrefix: input.codePrefix.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "CRM",
        designJson: input.design ?? null,
        affiliateName: input.affiliateName?.trim() || null,
        affiliatePhone: input.affiliatePhone?.trim() || null,
        affiliateCommissionRate: input.affiliateCommissionRate ?? "0.00",
        createdBy: actor.id,
      }),
    );
  });
  await logAudit(actor.audit, {
    action: "crm.couponProgram.create",
    entityType: "couponProgram",
    entityId: programId,
    newValue: { ...input, branchId },
  });
  return { programId };
}

export async function createUnifiedCrmCouponProgram(
  actor: CrmActor,
  input: {
    archetype: "COUPON_BATCH" | "AFFILIATE" | "BOUNCE_BACK" | "FIRST_ORDER" | "DIRECT_PROMO";
    applicationMode: "COUPON" | "AUTO";
    name: string;
    description?: string;
    codePrefix: string;
    type: "PERCENT" | "AMOUNT";
    status: "DRAFT" | "ACTIVE";
    discountPercent?: string;
    discountAmount?: string;
    maxDiscountAmount?: string;
    minOrderSpend: string;
    freeShipping: boolean;
    shippingDiscountAmount: string;
    scope: "ALL" | "CATEGORIES" | "PRODUCTS";
    targetCategoryIds?: number[];
    targetProductIds?: number[];
    customerTier?: "RETAIL" | "WHOLESALE" | "GOVERNMENT";
    branchId?: number | null;
    validFrom: string;
    validTo?: string | null;
    perCouponLimit: number;
    perCustomerLimit: number;
    isFirstOrderSelfService: boolean;
    initialBatchCount: number;
    customCodes?: string[];
    exportPdfOnCreate: boolean;
    affiliateName?: string;
    affiliatePhone?: string;
    affiliateCommissionRate: string;
    design?: PromotionDesignMeta;
    campaignId?: number | null;
  },
) {
  if (input.validTo && input.validTo < input.validFrom) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء الصلاحية غير صالح",
        why: "نهاية الصلاحية تسبق تاريخ البدء",
        doThis: "حدد تاريخ انتهاء لاحقاً لتاريخ البداية أو اتركه فارغاً",
      }),
    });
  }

  const isDirectPromo = input.archetype === "DIRECT_PROMO" || input.applicationMode === "AUTO";
  const isFirstOrder = input.archetype === "FIRST_ORDER" || input.isFirstOrderSelfService;

  if (input.type === "PERCENT") {
    if (!input.discountPercent || money(input.discountPercent).lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "نسبة الخصم غير صالحة",
          why: "يجب تحديد نسبة خصم موجبة أكبر من صفر عند اختيار نوع الخصم بالنسبة المئوية",
          doThis: "أدخل نسبة خصم بين 0.01 و 100",
        }),
      });
    }
    if (!isDirectPromo && (!input.maxDiscountAmount || money(input.maxDiscountAmount).lte(0))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سقف الخصم الأقصى مطلوب",
          why: "عروض النسبة المئوية في برامج الكوبونات تتطلب سقفاً مالياً أقصى (بالدينار) لمنع الخسائر غير المتوقعة",
          doThis: "حدد سقف الخصم الأقصى بالدينار العراقي ثم أعد الحفظ",
        }),
      });
    }
  } else {
    if (!input.discountAmount || money(input.discountAmount).lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الخصم غير صالح",
          why: "يجب تحديد مبلغ خصم موجب أكبر من صفر عند اختيار نوع الخصم بالمبلغ المقطوع",
          doThis: "أدخل مبلغ الخصم بالدينار العراقي",
        }),
      });
    }
  }

  if (isFirstOrder && !isDirectPromo && (input.perCustomerLimit !== 1 || input.perCouponLimit !== 1)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر إنشاء برنامج كوبون الطلب الأول",
        why: "هذا البرنامج يجب أن يسمح باستخدام واحد وكوبون واحد للعميل",
        doThis: "اضبط حدي الاستخدام لكل كوبون ولكل عميل على 1 ثم احفظ البرنامج",
      }),
    });
  }

  const branchId = ownBranch(actor, input.branchId);

  const dbResult = await withTx(async (tx) => {
    const authority = await loadCurrentOperationalAuthorityTx(tx, actor.id);
    assertCouponDiscountWithinCaps(authority, {
      type: input.type,
      discountPercent: input.discountPercent ?? null,
      discountAmount: input.discountAmount ?? null,
      maxDiscountAmount: input.maxDiscountAmount ?? null,
    });
    await assertBelowCostTargets(tx, {
      scope: input.scope,
      type: input.type,
      allowBelowCost: false,
      applyToBaseUnitOnly: true,
      customerTier: input.customerTier,
      discountPercent: input.discountPercent,
      discountAmount: input.discountAmount,
      maxDiscountAmount: input.maxDiscountAmount ?? null,
      targets:
        input.scope === "CATEGORIES"
          ? (input.targetCategoryIds ?? []).map((categoryId) => ({ categoryId }))
          : input.scope === "PRODUCTS"
            ? (input.targetProductIds ?? []).map((productId) => ({ productId }))
            : undefined,
    });
    const targetStatus = input.status;
    if (input.campaignId != null) {
      const campaign = await getCampaignForWrite(tx, input.campaignId, actor);
      if (targetStatus === "ACTIVE" && !["APPROVED", "SCHEDULED", "ACTIVE"].includes(campaign.status)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تفعيل برنامج الكوبونات",
            why: "اعتمد الحملة أولاً قبل تفعيل برنامج الكوبونات المرتبط بها",
            doThis: "اعتمد الحملة التسويقية أو انقلها إلى حالة مجدولة أو نشطة ثم فعّل البرنامج",
          }),
        });
      }
    }

    const effectiveAppMode = isDirectPromo ? "AUTO" : "COUPON";

    const promoInsertResult = await tx.insert(promotions).values({
      campaignId: input.campaignId ?? null,
      name: input.name,
      description: input.description ?? null,
      type: input.type,
      discountPercent: input.type === "PERCENT" ? (input.discountPercent ?? "0") : "0",
      discountAmount: input.type === "AMOUNT" ? (input.discountAmount ?? "0") : "0",
      maxDiscountAmount: input.type === "PERCENT" ? (input.maxDiscountAmount ?? null) : null,
      minOrderSpend: isDirectPromo ? "0" : (input.minOrderSpend ?? "0"),
      freeShipping: isDirectPromo ? false : (input.freeShipping ?? false),
      shippingDiscountAmount: isDirectPromo ? "0" : (input.shippingDiscountAmount ?? "0"),
      scope: input.scope,
      effectiveFrom: new Date(input.validFrom),
      effectiveTo: input.validTo ? new Date(input.validTo) : null,
      customerTier: input.customerTier ?? null,
      branchId,
      minLineAmount: "0",
      priority: 0,
      isActive: targetStatus === "ACTIVE",
      applicationMode: effectiveAppMode,
      isStoreManaged: false,
      createdBy: actor.id,
    });
    const promotionId = extractInsertId(promoInsertResult);

    if (input.scope === "CATEGORIES" && input.targetCategoryIds?.length) {
      await tx.insert(promotionTargets).values(
        input.targetCategoryIds.map((categoryId) => ({
          promotionId,
          categoryId,
        })),
      );
    } else if (input.scope === "PRODUCTS" && input.targetProductIds?.length) {
      await tx.insert(promotionTargets).values(
        input.targetProductIds.map((productId) => ({
          promotionId,
          productId,
        })),
      );
    }

    if (isDirectPromo) {
      await logAuditTx(tx, actor.audit, {
        action: "crm.promotion.createDirect",
        entityType: "promotion",
        entityId: promotionId,
        newValue: {
          promotionId,
          name: input.name,
          applicationMode: "AUTO",
          type: input.type,
          discountPercent: input.discountPercent,
          discountAmount: input.discountAmount,
        },
      });
      return {
        promotionId,
        programId: null,
        name: input.name,
        codePrefix: "",
        status: targetStatus,
        applicationMode: "AUTO" as const,
        codes: [] as string[],
        batchReference: null,
      };
    }

    const safePrefix = input.codePrefix.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "CRM";

    if (targetStatus === "ACTIVE" && isFirstOrder) {
      const activationLock = (
        await tx
          .select({ id: storeSettings.id })
          .from(storeSettings)
          .where(eq(storeSettings.id, 1))
          .for("update")
          .limit(1)
      )[0];
      if (!activationLock) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تفعيل برنامج كوبون الطلب الأول",
            why: "لا يوجد صف إعدادات المتجر الذي يحمي التفعيل المتزامن",
            doThis: "أكمل إعدادات المتجر ثم أعد محاولة التفعيل",
          }),
        });
      }
      const anotherFirstOrderProgram = (
        await tx
          .select({ id: couponPrograms.id })
          .from(couponPrograms)
          .where(
            and(
              eq(couponPrograms.status, "ACTIVE"),
              eq(couponPrograms.isFirstOrderSelfService, true),
              branchId == null
                ? undefined
                : or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, branchId)),
            ),
          )
          .for("update")
          .limit(1)
      )[0];
      if (anotherFirstOrderProgram) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تفعيل برنامج كوبون الطلب الأول",
            why: "يوجد برنامج فعّال آخر يخدم الفرع نفسه أو يغطي كل الفروع",
            doThis: "أوقف البرنامج الحالي أولاً، ثم فعّل هذا البرنامج",
          }),
        });
      }
    }

    const effectiveDesign: PromotionDesignMeta = {
      ...(input.design ?? {}),
      isAutoBounceBack: input.archetype === "BOUNCE_BACK" ? true : input.design?.isAutoBounceBack,
    };

    const progInsertResult = await tx.insert(couponPrograms).values({
      campaignId: input.campaignId ?? null,
      promotionId,
      name: input.name,
      status: targetStatus,
      branchId,
      validFrom: new Date(input.validFrom),
      validTo: input.validTo ? new Date(input.validTo) : null,
      perCouponLimit: isFirstOrder ? 1 : input.perCouponLimit,
      perCustomerLimit: isFirstOrder ? 1 : input.perCustomerLimit,
      isFirstOrderSelfService: isFirstOrder,
      codePrefix: safePrefix,
      designJson: effectiveDesign,
      affiliateName: input.affiliateName?.trim() || null,
      affiliatePhone: input.affiliatePhone?.trim() || null,
      affiliateCommissionRate: input.affiliateCommissionRate ?? "0.00",
      createdBy: actor.id,
    });
    const programId = extractInsertId(progInsertResult);

    if (input.customCodes && input.customCodes.length > 0) {
      const rawCodes = input.customCodes.map((s) => normalizeCode(s)).filter(Boolean);
      const duplicates = rawCodes.filter((code, idx) => rawCodes.indexOf(code) !== idx);
      if (duplicates.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تكرار في الأكواد المخصصة",
            why: `تحتوي القائمة على أكواد مكررة بعد التنسيق: ${Array.from(new Set(duplicates)).slice(0, 3).join(", ")}`,
            doThis: "احذف الأكواد المكررة ثم أعد المحاولة",
          }),
        });
      }
    }

    let issuedCodes: string[] = [];
    let batchReference: string | null = null;
    const requestedCount = input.customCodes?.length ? input.customCodes.length : input.initialBatchCount;

    if (requestedCount > 0 && !isFirstOrder) {
      const issuedAt = new Date();
      batchReference = `CP-${programId}-${issuedAt.toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(2).toString("hex").toUpperCase()}`;
      const uniqueCodes = new Set<string>();

      if (input.customCodes && input.customCodes.length > 0) {
        for (const raw of input.customCodes) {
          const norm = normalizeCode(raw);
          if (norm) uniqueCodes.add(norm);
        }
      } else {
        while (uniqueCodes.size < requestedCount) {
          uniqueCodes.add(makeCode(safePrefix));
        }
      }

      const couponRows = Array.from(uniqueCodes, (code) => ({
        programId,
        customerId: null,
        code,
        codeHash: codeHash(code),
        status: "ACTIVE" as const,
        issuedAt,
      }));

      if (couponRows.length > 0) {
        await tx.insert(coupons).values(couponRows);
        await logAuditTx(tx, actor.audit, {
          action: "crm.coupon.issue",
          entityType: "couponProgram",
          entityId: programId,
          newValue: { batchReference, count: couponRows.length, issuedAt: issuedAt.toISOString() },
        });
        issuedCodes = couponRows.map((r) => r.code);
      }
    }

    await logAuditTx(tx, actor.audit, {
      action: "crm.couponProgram.createUnified",
      entityType: "couponProgram",
      entityId: programId,
      newValue: {
        programId,
        promotionId,
        name: input.name,
        codePrefix: safePrefix,
        branchId,
        type: input.type,
        discountPercent: input.discountPercent,
        discountAmount: input.discountAmount,
        maxDiscountAmount: input.maxDiscountAmount,
        minOrderSpend: input.minOrderSpend,
        affiliateName: input.affiliateName,
        affiliateCommissionRate: input.affiliateCommissionRate,
        initialIssuedCount: issuedCodes.length,
      },
    });

    return {
      programId,
      promotionId,
      name: input.name,
      codePrefix: safePrefix,
      status: targetStatus,
      applicationMode: "COUPON" as const,
      codes: issuedCodes,
      batchReference,
    };
  });

  let pdf: { base64: string; filename: string; pageCount: number } | null = null;
  let pdfWarning: string | null = null;

  if (input.exportPdfOnCreate && dbResult.codes.length > 0 && dbResult.programId != null) {
    try {
      const design = (input.design ?? {}) as PromotionDesignMeta;
      let heroDiscount = "";
      if (input.type === "PERCENT") {
        heroDiscount = `خصم ${Number(input.discountPercent)}%`;
      } else if (input.discountAmount) {
        heroDiscount = `خصم ${Number(input.discountAmount).toLocaleString()} د.ع`;
      }
      const discountCap =
        input.type === "PERCENT" && input.maxDiscountAmount && money(input.maxDiscountAmount).gt(0)
          ? `سقف الخصم: ${Number(input.maxDiscountAmount).toLocaleString()} د.ع`
          : null;
      const minSpend =
        input.minOrderSpend && money(input.minOrderSpend).gt(0)
          ? `للطلبات بقيمة ${Number(input.minOrderSpend).toLocaleString()} د.ع فأكثر`
          : null;
      const activeDaysText =
        design.activeDays && design.activeDays.length > 0 && design.activeDays.length < 7
          ? `متاح: ${formatActiveDays(design.activeDays)}`
          : null;

      const items: CouponPdfItem[] = dbResult.codes.map((code) => ({
        code,
        title: design.title || input.name,
        subtitle: design.subtitle,
        heroDiscount,
        discountCap,
        minSpend,
        terms: design.terms,
        validTo: input.validTo ? new Date(input.validTo) : null,
        activeDaysText,
        color: design.color || "#0D6B52",
      }));

      const pdfDoc = await generateCouponsStandalonePdf({
        programName: input.name,
        coupons: items,
      });

      pdf = {
        base64: Buffer.from(pdfDoc.pdfBytes).toString("base64"),
        filename: `coupons-${dbResult.codePrefix}-${dbResult.codes.length}cards.pdf`,
        pageCount: pdfDoc.pageCount,
      };
    } catch (pdfErr) {
      console.error("[CRM] Failed to generate PDF post-commit:", pdfErr);
      pdfWarning =
        "تم حفظ البرنامج وإصدار الكوبونات بنجاح، ولكن تعذر توليد ملف PDF تلقائياً. يمكنك تصديرها لاحقاً من قائمة الكوبونات.";
    }
  }

  return {
    ...dbResult,
    pdf,
    pdfWarning,
  };
}

export async function updateCrmCouponProgramTx(
  tx: Tx,
  actor: CrmActor,
  input: {
    programId: number;
    name: string;
    validTo?: string | null;
    campaignId?: number | null;
  },
) {
  const program = (
    await tx
      .select()
      .from(couponPrograms)
      .where(eq(couponPrograms.id, input.programId))
      .for("update")
      .limit(1)
  )[0];
  if (!program) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "برنامج الكوبونات غير موجود",
        why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
        doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
      }),
    });
  }
  ownBranch(actor, program.branchId == null ? null : Number(program.branchId));
  if (program.status === "ENDED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تعديل برنامج كوبونات منتهٍ",
        why: "البرامج المنتهية مقفلة نهائياً حفاظاً على سجلات التدقيق والأداء",
        doThis: "أنشئ برنامج كوبونات جديداً بدلاً من تعديل البرنامج المنتهي",
      }),
    });
  }
  const validFromYmd =
    program.validFrom instanceof Date
      ? program.validFrom.toISOString().slice(0, 10)
      : String(program.validFrom ?? "").slice(0, 10);
  if (input.validTo && validFromYmd && input.validTo < validFromYmd) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء البرنامج أقدم من تاريخ بدايته",
        why: `تاريخ الانتهاء (${input.validTo}) يسبق تاريخ بداية البرنامج (${validFromYmd})`,
        doThis: "اختر تاريخ انتهاء مساوياً لتاريخ البداية أو لاحقاً له",
      }),
    });
  }
  const nextCampaignId = input.campaignId ?? null;
  if (nextCampaignId != null) {
    const campaign = await getCampaignForWrite(tx, nextCampaignId, actor);
    if (program.status === "ACTIVE" && !["APPROVED", "SCHEDULED", "ACTIVE"].includes(campaign.status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تفعيل برنامج الكوبونات",
          why: "اعتمد الحملة أولاً قبل تفعيل برنامج الكوبونات المرتبط بها",
          doThis: "اعتمد الحملة التسويقية أو انقلها إلى حالة مجدولة أو نشطة ثم فعّل البرنامج",
        }),
      });
    }
  }
  const trimmedName = input.name.trim();
  const nextValidTo = input.validTo ? new Date(input.validTo) : null;
  await tx
    .update(couponPrograms)
    .set({
      name: trimmedName,
      validTo: nextValidTo,
      campaignId: nextCampaignId,
    })
    .where(eq(couponPrograms.id, input.programId));

  const promotion = (
    await tx
      .select()
      .from(promotions)
      .where(eq(promotions.id, program.promotionId))
      .for("update")
      .limit(1)
  )[0];
  if (promotion && promotion.applicationMode === "COUPON") {
    const siblingPrograms = await tx
      .select({
        id: couponPrograms.id,
        status: couponPrograms.status,
        validTo: couponPrograms.validTo,
        campaignId: couponPrograms.campaignId,
      })
      .from(couponPrograms)
      .where(
        and(
          eq(couponPrograms.promotionId, program.promotionId),
          ne(couponPrograms.id, input.programId),
          ne(couponPrograms.status, "ENDED"),
        ),
      );
    if (siblingPrograms.length === 0) {
      await tx
        .update(promotions)
        .set({
          name: trimmedName,
          effectiveTo: nextValidTo,
          campaignId: nextCampaignId,
          isActive: program.status === "ACTIVE",
        })
        .where(eq(promotions.id, program.promotionId));
    } else {
      const toYmdVal = (v: Date | string | null | undefined) =>
        !v ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
      const allValidTos = [input.validTo ?? null, ...siblingPrograms.map((s) => toYmdVal(s.validTo))];
      const widestYmd = allValidTos.some((v) => v == null)
        ? null
        : allValidTos.reduce<string | null>((acc, cur) => (acc == null || (cur != null && cur > acc) ? cur : acc), null);
      const allSameCampaign = siblingPrograms.every(
        (s) => (s.campaignId == null ? null : Number(s.campaignId)) === nextCampaignId,
      );
      await tx
        .update(promotions)
        .set({
          effectiveTo: widestYmd ? new Date(widestYmd) : null,
          ...(allSameCampaign ? { campaignId: nextCampaignId } : {}),
          isActive: program.status === "ACTIVE" || siblingPrograms.some((s) => s.status === "ACTIVE"),
        })
        .where(eq(promotions.id, program.promotionId));
    }
  }

  return {
    name: program.name,
    validTo: program.validTo,
    campaignId: program.campaignId,
  };
}

export async function updateCrmCouponProgram(
  actor: CrmActor,
  input: {
    programId: number;
    name: string;
    validTo?: string | null;
    campaignId?: number | null;
  },
) {
  const previous = await withTx((tx) => updateCrmCouponProgramTx(tx, actor, input));
  await logAudit(actor.audit, {
    action: "crm.couponProgram.update",
    entityType: "couponProgram",
    entityId: input.programId,
    oldValue: previous,
    newValue: {
      name: input.name.trim(),
      validTo: input.validTo ?? null,
      campaignId: input.campaignId ?? null,
    },
  });
  return { ok: true };
}

export async function setCrmCouponProgramStatus(
  actor: CrmActor,
  input: { programId: number; status: ProgramStatus },
) {
  await withTx(async (tx) => {
    const program = (await tx.select().from(couponPrograms).where(eq(couponPrograms.id, input.programId)).limit(1))[0];
    if (!program) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "برنامج الكوبونات غير موجود",
          why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
          doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
        }),
      });
    }
    ownBranch(actor, program.branchId == null ? null : Number(program.branchId));
    if (program.status === "ENDED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إعادة فتح برنامج منتهٍ",
          why: "برامج الكوبونات المنتهية مغلقة نهائياً حفاظاً على دقة التقارير",
          doThis: "أنشئ برنامج كوبونات جديداً بدلاً من إعادة فتح البرنامج المنتهي",
        }),
      });
    }
    const transitions: Record<string, string[]> = {
      DRAFT: ["ACTIVE", "ENDED"],
      ACTIVE: ["PAUSED", "ENDED"],
      PAUSED: ["ACTIVE", "ENDED"],
    };
    if (program.status !== input.status && !transitions[program.status]?.includes(input.status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تغيير حالة برنامج الكوبونات",
          why: `انتقال حالة غير مسموح من ${program.status} إلى ${input.status}`,
          doThis: "اختر حالة مسموحة وفق دورة حياة البرنامج (مسودة، نشط، موقوف، منتهٍ)",
        }),
      });
    }
    if (input.status === "ACTIVE") {
      const promotion = (await tx.select().from(promotions).where(eq(promotions.id, program.promotionId)).limit(1))[0];
      if (!promotion || promotion.applicationMode !== "COUPON") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تفعيل برنامج الكوبونات",
            why: "لا يمكن التفعيل قبل تفعيل عرض كوبون صالح مرتبط بالبرنامج",
            doThis: "تحقق من العرض الترويجي المرتبط وتأكد أن نمطه مضبوط على كوبون",
          }),
        });
      }
      if (!promotion.isActive) {
        await tx.update(promotions).set({ isActive: true }).where(eq(promotions.id, program.promotionId));
      }
      if (program.campaignId != null) {
        const campaign = (await tx.select().from(crmCampaigns).where(eq(crmCampaigns.id, program.campaignId)).limit(1))[0];
        if (!campaign || !["APPROVED", "SCHEDULED", "ACTIVE"].includes(campaign.status)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر تفعيل برنامج الكوبونات",
              why: "اعتمد الحملة أولاً قبل تفعيل برنامج الكوبونات المرتبط بها",
              doThis: "اعتمد الحملة التسويقية أو انقلها إلى حالة مجدولة أو نشطة ثم فعّل البرنامج",
            }),
          });
        }
      }
      if (program.isFirstOrderSelfService) {
        const activationLock = (
          await tx
            .select({ id: storeSettings.id })
            .from(storeSettings)
            .where(eq(storeSettings.id, 1))
            .for("update")
            .limit(1)
        )[0];
        if (!activationLock) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذر تفعيل برنامج كوبون الطلب الأول",
              why: "لا يوجد صف إعدادات المتجر الذي يحمي التفعيل المتزامن",
              doThis: "أكمل إعدادات المتجر ثم أعد محاولة التفعيل",
            }),
          });
        }
        const anotherFirstOrderProgram = (
          await tx
            .select({ id: couponPrograms.id })
            .from(couponPrograms)
            .where(
              and(
                eq(couponPrograms.status, "ACTIVE"),
                eq(couponPrograms.isFirstOrderSelfService, true),
                ne(couponPrograms.id, input.programId),
                program.branchId == null
                  ? undefined
                  : or(isNull(couponPrograms.branchId), eq(couponPrograms.branchId, program.branchId)),
              ),
            )
            .for("update")
            .limit(1)
        )[0];
        if (anotherFirstOrderProgram) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر تفعيل برنامج كوبون الطلب الأول",
              why: "يوجد برنامج فعّال آخر يخدم الفرع نفسه أو يغطي كل الفروع",
              doThis: "أوقف البرنامج الحالي أولاً، ثم فعّل هذا البرنامج",
            }),
          });
        }
      }
    }
    await tx.update(couponPrograms).set({ status: input.status }).where(eq(couponPrograms.id, input.programId));
    if (input.status !== "ACTIVE") {
      const otherActiveProgram = (
        await tx
          .select({ id: couponPrograms.id })
          .from(couponPrograms)
          .where(
            and(
              eq(couponPrograms.promotionId, program.promotionId),
              ne(couponPrograms.id, input.programId),
              eq(couponPrograms.status, "ACTIVE"),
            ),
          )
          .limit(1)
      )[0];
      if (!otherActiveProgram) {
        await tx
          .update(promotions)
          .set({ isActive: false })
          .where(and(eq(promotions.id, program.promotionId), eq(promotions.applicationMode, "COUPON")));
      }
    }
  });
  await logAudit(actor.audit, {
    action: "crm.couponProgram.status",
    entityType: "couponProgram",
    entityId: input.programId,
    newValue: { status: input.status },
  });
  return { ok: true };
}

export async function issueCrmCoupons(
  actor: CrmActor,
  input: { programId: number; count: number; customerId?: number | null },
  assertManualIssueAllowed: (program: { isFirstOrderSelfService: boolean }) => void,
) {
  const issuedAt = new Date();
  const batchReference = `CP-${input.programId}-${issuedAt.toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const issued = await withTx(async (tx) => {
    const program = (
      await tx.select().from(couponPrograms).where(eq(couponPrograms.id, input.programId)).for("update").limit(1)
    )[0];
    if (!program) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "برنامج الكوبونات غير موجود",
          why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
          doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
        }),
      });
    }
    ownBranch(actor, program.branchId == null ? null : Number(program.branchId));
    if (program.status === "ENDED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "البرنامج منتهٍ",
          why: "لا يمكن إصدار كوبونات جديدة على برنامج منتهي الصلاحية",
          doThis: "اختر برنامجاً نشطاً أو أنشئ برنامج كوبونات جديداً للإصدار",
        }),
      });
    }
    assertManualIssueAllowed(program);
    const uniqueCodes = new Set<string>();
    while (uniqueCodes.size < input.count) uniqueCodes.add(makeCode(program.codePrefix));
    const rows = Array.from(uniqueCodes, (code) => ({
      programId: input.programId,
      customerId: input.customerId ?? null,
      code,
      codeHash: codeHash(code),
      status: "ACTIVE" as const,
      issuedAt,
    }));
    await tx.insert(coupons).values(rows);
    await logAuditTx(tx, actor.audit, {
      action: "crm.coupon.issue",
      entityType: "couponProgram",
      entityId: input.programId,
      newValue: {
        batchReference,
        count: rows.length,
        customerId: input.customerId ?? null,
        issuedAt: issuedAt.toISOString(),
      },
    });
    return rows.map((row) => row.code);
  });
  return { codes: issued, batchReference, issuedAt };
}

export async function listCrmCouponBatches(
  actor: CrmActor,
  input: { programId: number; limit: number; offset: number },
) {
  const db = requireDb();
  const program = (await db.select().from(couponPrograms).where(eq(couponPrograms.id, input.programId)).limit(1))[0];
  if (!program) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "برنامج الكوبونات غير موجود",
        why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
        doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
      }),
    });
  }
  ownBranch(actor, program.branchId == null ? null : Number(program.branchId));
  const rows = await db
    .select({
      id: auditLogs.id,
      newValue: auditLogs.newValue,
      createdAt: auditLogs.createdAt,
      userId: auditLogs.userId,
      userName: users.name,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .where(
      and(
        eq(auditLogs.action, "crm.coupon.issue"),
        eq(auditLogs.entityType, "couponProgram"),
        eq(auditLogs.entityId, String(input.programId)),
      ),
    )
    .orderBy(desc(auditLogs.id))
    .limit(input.limit)
    .offset(input.offset);
  return rows.map((row) => {
    const value = (row.newValue ?? {}) as Record<string, unknown>;
    return {
      id: Number(row.id),
      batchReference: typeof value.batchReference === "string" ? value.batchReference : `CP-HIST-${row.id}`,
      count: Number(value.count ?? 0),
      customerId: value.customerId == null ? null : Number(value.customerId),
      issuedAt: typeof value.issuedAt === "string" ? new Date(value.issuedAt) : row.createdAt,
      issuedBy: row.userName ?? (row.userId == null ? "مستخدم غير معروف" : `#${row.userId}`),
    };
  });
}

export async function listIssuedCrmCoupons(
  actor: CrmActor,
  input: {
    programId: number;
    limit: number;
    offset: number;
    q?: string;
    status?: "ACTIVE" | "REDEEMED" | "VOID";
  },
) {
  const db = requireDb();
  const program = (await db.select().from(couponPrograms).where(eq(couponPrograms.id, input.programId)).limit(1))[0];
  if (!program) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "برنامج الكوبونات غير موجود",
        why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
        doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
      }),
    });
  }
  ownBranch(actor, program.branchId == null ? null : Number(program.branchId));
  const baseWhere = eq(coupons.programId, input.programId);
  const q = input.q ? `%${escapeLike(input.q.toUpperCase())}%` : null;
  const where = and(
    baseWhere,
    q == null ? undefined : sql`${coupons.code} LIKE ${q} ESCAPE '!'`,
    input.status == null ? undefined : eq(coupons.status, input.status),
  );
  const rows = await db.select().from(coupons).where(where).orderBy(desc(coupons.id)).limit(input.limit).offset(input.offset);
  const normalizedRows = rows.map((row) => ({
    ...row,
    id: Number(row.id),
    programId: Number(row.programId),
    customerId: row.customerId == null ? null : Number(row.customerId),
  }));
  const details = await withTx((tx) =>
    loadIssuedCouponDetails(
      tx,
      normalizedRows.map((row) => ({ id: row.id, customerId: row.customerId })),
    ),
  );
  const agg = (
    await db
      .select({
        total: sql<number>`COUNT(*)`,
        activeCount: sql<number>`COALESCE(SUM(CASE WHEN ${coupons.status} = 'ACTIVE' THEN 1 ELSE 0 END), 0)`,
      })
      .from(coupons)
      .where(where)
  )[0];
  const activeAgg = (
    await db
      .select({ activeCount: sql<number>`COALESCE(SUM(CASE WHEN ${coupons.status} = 'ACTIVE' THEN 1 ELSE 0 END), 0)` })
      .from(coupons)
      .where(baseWhere)
  )[0];
  return {
    rows: normalizedRows.map((row) => ({ ...row, ...details.get(row.id) })),
    total: Number(agg?.total ?? 0),
    activeCount: Number(activeAgg?.activeCount ?? 0),
  };
}

export async function markCrmCouponVoid(actor: CrmActor, input: { couponId: number }) {
  await withTx(async (tx) => {
    const row = (
      await tx
        .select({ coupon: coupons, program: couponPrograms })
        .from(coupons)
        .innerJoin(couponPrograms, eq(coupons.programId, couponPrograms.id))
        .where(eq(coupons.id, input.couponId))
        .limit(1)
    )[0];
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الكوبون غير موجود",
          why: `لم يتم العثور على الكوبون رقم ${input.couponId}`,
          doThis: "حدّث قائمة الكوبونات الصادرة وتأكد من اختيار كوبون موجود",
        }),
      });
    }
    ownBranch(actor, row.program.branchId == null ? null : Number(row.program.branchId));
    if (row.coupon.status !== "ACTIVE") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء كوبون مستخدم أو ملغى",
          why: `حالة الكوبون الحالية هي ${row.coupon.status} وليست ACTIVE`,
          doThis: "اختر كوبوناً نشطاً لم يُستخدم ولم يُلغَ من قبل",
        }),
      });
    }
    await tx
      .update(coupons)
      .set({ status: "VOID", voidedAt: new Date(), voidedBy: actor.id })
      .where(and(eq(coupons.id, input.couponId), eq(coupons.status, "ACTIVE")));
  });
  await logAudit(actor.audit, { action: "crm.coupon.void", entityType: "coupon", entityId: input.couponId });
  return { ok: true };
}

export async function exportCrmCouponsPdf(
  actor: CrmActor,
  input: { programId: number; codes?: string[] },
) {
  const db = requireDb();
  const program = (
    await db
      .select({
        id: couponPrograms.id,
        name: couponPrograms.name,
        branchId: couponPrograms.branchId,
        validTo: couponPrograms.validTo,
        designJson: couponPrograms.designJson,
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
      .leftJoin(promotions, eq(couponPrograms.promotionId, promotions.id))
      .where(eq(couponPrograms.id, input.programId))
      .limit(1)
  )[0];
  if (!program) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "برنامج الكوبونات غير موجود",
        why: `لم يتم العثور على برنامج الكوبونات برقم التعريف ${input.programId}`,
        doThis: "تأكد من اختيار برنامج كوبونات صالح من القائمة ثم أعد المحاولة",
      }),
    });
  }
  ownBranch(actor, program.branchId == null ? null : Number(program.branchId));

  let targetCodes: string[] = [];
  if (input.codes && input.codes.length > 0) {
    const normalized = Array.from(new Set(input.codes.map((c) => normalizeCode(c)).filter(Boolean)));
    if (!normalized.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "رموز الكوبونات غير صالحة",
          why: "لم يتم تمرير أي رمز كوبون صالح للتصدير",
          doThis: "تأكد من تحديد رموز كوبونات صحيحة ثم أعد المحاولة",
        }),
      });
    }
    const hashes = normalized.map((c) => codeHash(c));
    const rows = await db
      .select({ code: coupons.code })
      .from(coupons)
      .where(
        and(
          eq(coupons.programId, input.programId),
          eq(coupons.status, "ACTIVE"),
          inArray(coupons.codeHash, hashes),
        ),
      );
    const activeSet = new Set(rows.map((r) => normalizeCode(r.code)));
    const invalidOrInactive = normalized.filter((c) => !activeSet.has(c));
    if (invalidOrInactive.length > 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "بعض الكوبونات المطلوبة غير صالحة للتصدير",
          why: `هناك ${invalidOrInactive.length} كوبون غير نشط أو ملغى أو لا يتبع هذا البرنامج (${invalidOrInactive[0]})`,
          doThis: "تأكد من اختيار كوبونات نشطة تابعة للبرنامج المحدد فقط قبل تصدير ملف PDF",
        }),
      });
    }
    targetCodes = rows.map((r) => r.code);
  } else {
    const rows = await db
      .select({ code: coupons.code })
      .from(coupons)
      .where(and(eq(coupons.programId, input.programId), eq(coupons.status, "ACTIVE")))
      .orderBy(desc(coupons.id))
      .limit(500);
    targetCodes = rows.map((r) => r.code);
  }

  if (!targetCodes.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا توجد كوبونات صالحة للتصدير",
        why: "البرنامج لا يحوي أي كوبونات فعالة أو أن القائمة المحددة فارغة",
        doThis: "قم بإصدار كوبونات جديدة تابعة لهذا البرنامج أولاً قبل تصدير بطاقات PDF",
      }),
    });
  }

  const design = (program.designJson ?? {}) as PromotionDesignMeta;
  const heroDiscount = program.promoType
    ? formatPromotionSummary({
        type: program.promoType,
        discountPercent: program.promoPercent,
        discountAmount: program.promoAmount,
        fixedPrice: program.promoFixedPrice,
        bundlePrice: program.promoBundlePrice,
        bundleMode: program.promoBundleMode,
        pickCount: program.promoPickCount,
        buyQuantity: program.promoBuyQuantity,
        getQuantity: program.promoGetQuantity,
        getDiscountPercent: program.promoGetDiscountPercent,
        tierMode: program.promoTierMode,
      })
    : "";

  let discountCap = "";
  if (program.promoMaxDiscount && money(program.promoMaxDiscount).gt(0)) {
    discountCap = `سقف الخصم: ${Number(program.promoMaxDiscount).toLocaleString("en-US")} د.ع`;
  }

  let minSpend = "";
  if (program.promoMinSpend && money(program.promoMinSpend).gt(0)) {
    minSpend = `للطلبات بقيمة ${Number(program.promoMinSpend).toLocaleString("en-US")} د.ع فأكثر`;
  }

  const activeDaysText =
    design.activeDays && design.activeDays.length > 0 && design.activeDays.length < 7
      ? `متاح: ${formatActiveDays(design.activeDays)}`
      : null;

  const items: CouponPdfItem[] = targetCodes.map((code) => ({
    code,
    title: design.title || program.name,
    subtitle: design.subtitle,
    heroDiscount,
    discountCap: discountCap || null,
    minSpend: minSpend || null,
    terms: design.terms,
    validTo: program.validTo,
    activeDaysText,
    color: design.color || "#0D6B52",
  }));

  const result = await generateCouponsStandalonePdf({
    programName: program.name,
    coupons: items,
  });

  return {
    base64: result.base64,
    filename: result.filename,
    pageCount: result.pageCount,
  };
}
