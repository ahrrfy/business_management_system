// قراءة قائمة سندات الهدايا (بعزل الفرع) — الصادرة والواردة معاً مع اسم الطرف.
import { and, asc, desc, eq, like, or, sql } from "drizzle-orm";
import { customers, digitalOfferings, digitalSaleIntentItems, digitalSaleIntents, giftCampaigns, giftVoucherLines, giftVouchers, productUnits, productVariants, products, suppliers } from "../../../drizzle/schema";
import { money, round2 } from "../money";
import { requireDb } from "../tx";
import type { GiftDirection, GiftStatus } from "./helpers";

export interface GiftListScope {
  scopedBranchId: number | null;
  redactCost?: boolean;
}
export interface GiftListFilter {
  direction?: GiftDirection;
  status?: GiftStatus;
  branchId?: number;
  q?: string;
  limit?: number;
  redactCost?: boolean; // true ⇒ حجب totalCost من الحمولة (لمن لا يرى التكلفة — تدقيق Codex P1)
}

export async function listGifts(scope: GiftListScope, filter: GiftListFilter = {}) {
  const db = requireDb();
  const conds = [];
  // عزل الفرع: غير المرتفع يرى فرعه فقط؛ المرتفع يفلتر بـ filter.branchId اختيارياً.
  const branch = scope.scopedBranchId ?? filter.branchId;
  if (branch != null) conds.push(eq(giftVouchers.branchId, branch));
  if (filter.direction) conds.push(eq(giftVouchers.direction, filter.direction));
  if (filter.status) conds.push(eq(giftVouchers.status, filter.status));
  if (filter.q) {
    const q = `%${filter.q}%`;
    conds.push(or(like(giftVouchers.giftNumber, q), like(giftVouchers.reason, q), like(giftVouchers.supplierRef, q)));
  }
  const rows = await db
    .select({
      id: giftVouchers.id,
      giftNumber: giftVouchers.giftNumber,
      direction: giftVouchers.direction,
      branchId: giftVouchers.branchId,
      status: giftVouchers.status,
      giftType: giftVouchers.giftType,
      reason: giftVouchers.reason,
      sellable: giftVouchers.sellable,
      supplierId: giftVouchers.supplierId,
      supplierName: suppliers.name,
      customerId: giftVouchers.customerId,
      customerName: customers.name,
      supplierRef: giftVouchers.supplierRef,
      estimatedValue: giftVouchers.estimatedValue,
      totalCost: giftVouchers.totalCost,
      createdAt: giftVouchers.createdAt,
    })
    .from(giftVouchers)
    .leftJoin(suppliers, eq(giftVouchers.supplierId, suppliers.id))
    .leftJoin(customers, eq(giftVouchers.customerId, customers.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(giftVouchers.id))
    .limit(Math.min(filter.limit ?? 100, 200));
  // حجب التكلفة (تدقيق Codex P1): من لا يرى التكلفة لا يتلقّى totalCost في حمولة الشبكة (وإن أخفته الشاشة).
  return filter.redactCost ? rows.map((r) => ({ ...r, totalCost: null as string | null })) : rows;
}

/**
 * تفاصيل سند هدية للطباعة (G-م٣): الرأس + اسم الطرف (مورّد/عميل حسب الاتجاه) + الأسطر بأسماء المنتجات.
 * **بلا حقول تكلفة** — سند الهدية لا يعرض الكلفة (هدية مجانية). عزل الفرع: غير المرتفع (scopedBranchId
 * مضبوط) لا يرى سند فرعٍ آخر ⇒ null (الراوتر يترجمها NOT_FOUND كي لا يكشف وجوده).
 */
export async function getGiftVoucher(scope: GiftListScope, giftId: number) {
  const db = requireDb();
  const gv = (
    await db
      .select({
        id: giftVouchers.id,
        giftNumber: giftVouchers.giftNumber,
        direction: giftVouchers.direction,
        branchId: giftVouchers.branchId,
        giftType: giftVouchers.giftType,
        reason: giftVouchers.reason,
        status: giftVouchers.status,
        sellable: giftVouchers.sellable,
        totalCost: giftVouchers.totalCost,
        campaignId: giftVouchers.campaignId,
        campaignName: giftCampaigns.name,
        campaignBudgetCost: giftCampaigns.budgetCost,
        campaignStartDate: giftCampaigns.startDate,
        campaignEndDate: giftCampaigns.endDate,
        createdAt: giftVouchers.createdAt,
        supplierName: suppliers.name,
        supplierPhone: suppliers.phone,
        customerName: customers.name,
        customerPhone: customers.phone,
      })
      .from(giftVouchers)
      .leftJoin(suppliers, eq(giftVouchers.supplierId, suppliers.id))
      .leftJoin(customers, eq(giftVouchers.customerId, customers.id))
      .leftJoin(giftCampaigns, eq(giftVouchers.campaignId, giftCampaigns.id))
      .where(eq(giftVouchers.id, giftId))
      .limit(1)
  )[0];
  if (!gv) return null;
  if (scope.scopedBranchId != null && Number(gv.branchId) !== scope.scopedBranchId) return null;
  const includeCost = scope.redactCost === false;
  let campaignSpent: string | null = null;
  let campaignRemaining: string | null = null;
  if (gv.campaignId != null) {
    const [spentRow] = await db
      .select({
        spent: sql<string>`COALESCE(SUM(CASE WHEN ${giftVouchers.status} = 'DELIVERED' THEN ${giftVouchers.totalCost} ELSE 0 END), 0)`,
      })
      .from(giftVouchers)
      .where(eq(giftVouchers.campaignId, Number(gv.campaignId)));
    campaignSpent = round2(money(spentRow?.spent ?? "0")).toFixed(2);
    if (gv.campaignBudgetCost != null) {
      campaignRemaining = round2(money(gv.campaignBudgetCost).minus(money(campaignSpent))).toFixed(2);
    }
  }
  const rawLines = await db
    .select({
      variantId: giftVoucherLines.variantId,
      productName: products.name,
      sku: productVariants.sku,
      unitName: productUnits.unitName,
      quantity: giftVoucherLines.quantity,
      baseQuantity: giftVoucherLines.baseQuantity,
      lineCost: giftVoucherLines.lineCost,
      liveCostPrice: productVariants.costPrice,
    })
    .from(giftVoucherLines)
    .innerJoin(productVariants, eq(productVariants.id, giftVoucherLines.variantId))
    .innerJoin(products, eq(products.id, productVariants.productId))
    .innerJoin(productUnits, eq(productUnits.id, giftVoucherLines.productUnitId))
    .where(eq(giftVoucherLines.giftVoucherId, giftId));
  const [digitalIntent] = await db
    .select({ id: digitalSaleIntents.id })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.clientRequestId, `GIFT_VOUCHER:${giftId}`))
    .limit(1);
  const digitalItems = digitalIntent
    ? await db
        .select({
          variantId: digitalOfferings.variantId,
          providerReference: digitalSaleIntentItems.providerReference,
          studentName: digitalSaleIntentItems.studentNameSnapshot,
          studentPhone: digitalSaleIntentItems.studentPhoneSnapshot,
          subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
        })
        .from(digitalSaleIntentItems)
        .innerJoin(digitalOfferings, eq(digitalSaleIntentItems.offeringId, digitalOfferings.id))
        .where(eq(digitalSaleIntentItems.intentId, Number(digitalIntent.id)))
        .orderBy(asc(digitalSaleIntentItems.id))
    : [];
  const liveVoucherCost = round2(
    rawLines.reduce(
      (sum, line) =>
        sum.plus(
          digitalIntent
            ? money(line.lineCost ?? "0")
            : money(line.liveCostPrice ?? "0").times(line.baseQuantity),
        ),
      money(0),
    ),
  );
  const wouldExceedCampaignBudget = Boolean(
    gv.campaignId != null &&
      gv.campaignBudgetCost != null &&
      gv.status === "PENDING_APPROVAL" &&
      money(campaignSpent ?? "0").plus(liveVoucherCost).gt(money(gv.campaignBudgetCost)),
  );
  const createdBase = gv.createdAt instanceof Date ? gv.createdAt : new Date(String(gv.createdAt));
  const lines = rawLines.map(({ liveCostPrice: _c, lineCost: _lc, variantId: _vid, ...rest }, idx) => {
    const dig = digitalItems[idx];
    const dur = dig?.subscriptionDurationDays != null && dig.subscriptionDurationDays > 0 ? Number(dig.subscriptionDurationDays) : null;
    const expiresAt = dur != null ? new Date(createdBase.getTime() + dur * 86_400_000).toISOString().slice(0, 10) : null;
    return {
      ...rest,
      providerReference: dig?.providerReference ?? null,
      studentName: dig?.studentName ?? null,
      studentPhone: dig?.studentPhone ?? null,
      subscriptionDurationDays: dur,
      expiresAt,
    };
  });
  const { totalCost: rawTotalCost, campaignBudgetCost: rawBudgetCost, ...gvBase } = gv;
  const costFields: {
    totalCost?: string | null;
    campaignBudgetCost?: string | null;
    campaignSpent?: string | null;
    campaignRemaining?: string | null;
  } = includeCost
    ? {
        totalCost: rawTotalCost,
        campaignBudgetCost: rawBudgetCost,
        campaignSpent,
        campaignRemaining,
      }
    : {};
  return {
    ...gvBase,
    ...costFields,
    wouldExceedCampaignBudget,
    partyName: gv.direction === "IN" ? gv.supplierName : gv.customerName,
    partyPhone: gv.direction === "IN" ? gv.supplierPhone : gv.customerPhone,
    lines,
  };
}
