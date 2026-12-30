import { lockEconomicInventoryScope, readEconomicOwnedPositions } from "./economicOwnership";
/**
 * النواة المالية المشتركة لإعادة تقييم التكلفة (طلب مفرد أو موجة جماعية).
 *
 * الترتيب إلزامي: قفل المتغيّر ← قفل أرصدة فروعه ← مقارنة اللقطة ← تحديث التكلفة
 * ← أثر التدقيق ← قيد ADJUST لكل فرع. لا تستعمل هذه الدوال خارج معاملة `withTx`.
 */
import Decimal from "decimal.js";
import { quantityNumber } from "@shared/quantity";
import { TRPCError } from "@trpc/server";
import { asc, eq, inArray } from "drizzle-orm";
import {
  branchStock,
  productVariants,
  products,
} from "../../../drizzle/schema";
import { logAuditTx } from "../auditService";
import { appErrorMessage } from "../../../shared/errors";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { syncBundlesContainingComponents } from "../bundleService";
import { money, round2, toDbMoney } from "../money";
import type { Actor } from "../tx";

export type CostRevaluationPurpose = "CORRECTION" | "IMPAIRMENT";

export interface BranchQuantitySnapshot {
  branchId: number;
  quantity: number;
}

export interface LockedCostRevaluationTarget {
  variantId: number;
  oldCost: Decimal;
  branchQuantities: BranchQuantitySnapshot[];
}

export type CostRevaluationSnapshotCheck =
  | { ok: true; target: LockedCostRevaluationTarget }
  | {
      ok: false;
      variantId: number;
      reason: "COST_DRIFT" | "QUANTITY_DRIFT" | "INELIGIBLE";
      message: string;
      actual?: {
        cost: string;
        branchQuantities: BranchQuantitySnapshot[];
      };
    };

export async function loadBranchQuantitySnapshot(
  tx: Tx,
  variantId: number,
): Promise<BranchQuantitySnapshot[]> {
  const scope = await lockEconomicInventoryScope(tx, [variantId]);
  const { positions } = await readEconomicOwnedPositions(tx, scope, variantId);
  return positions.map(p => ({ branchId: p.branchId, quantity: p.ownedQuantity })).filter(p => p.quantity !== 0);

}

export function totalBranchQuantity(rows: BranchQuantitySnapshot[]): number {
  return rows.reduce((sum, row) => quantityNumber(new Decimal(sum).plus(row.quantity)), 0);
}

export function parseBranchQuantitySnapshot(
  raw: unknown,
): BranchQuantitySnapshot[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((row) => ({
      branchId: Number((row as BranchQuantitySnapshot)?.branchId),
      quantity: Number((row as BranchQuantitySnapshot)?.quantity),
    }))
    .filter(
      (row) => Number.isFinite(row.branchId) && Number.isFinite(row.quantity),
    )
    .sort((a, b) => a.branchId - b.branchId);
}

export function sameBranchQuantitySnapshot(
  expected: BranchQuantitySnapshot[],
  live: BranchQuantitySnapshot[],
): boolean {
  if (expected.length !== live.length) return false;
  return expected.every(
    (row, index) =>
      row.branchId === live[index].branchId &&
      row.quantity === live[index].quantity,
  );
}

export function assertCostRevaluationBranchAuthority(
  rows: BranchQuantitySnapshot[],
  actor: Actor & { isOwner?: boolean | null },
  verb: string,
): void {
  if (canCrossBranches(actor)) return;
  const hasForeignStock = rows.some(
    (row) => Number(row.branchId) !== Number(actor.branchId),
  );
  if (hasForeignStock) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `تعذّر ${verb} إعادة تقييم التكلفة`,
        why: "التكلفة عامّة وهذا الصنف له رصيدٌ في فرعٍ آخر",
        doThis: "اطلب من الإدارة العامة تنفيذ الإجراء",
      }),
    });
  }
}

/** يقفل الهدف ويعيد نتيجةً بدلاً من الرمي كي تستطيع الموجة تسجيل CONFLICTED داخل معاملتها. */
export async function lockAndCheckCostRevaluationSnapshot(
  tx: Tx,
  input: {
    variantId: number;
    expectedOldCost: string;
    expectedBranchQuantities: BranchQuantitySnapshot[];
    actor: Actor & { isOwner?: boolean | null };
    authorityVerb: string;
  },
): Promise<CostRevaluationSnapshotCheck> {
  return (await lockAndCheckCostRevaluationSnapshots(tx, [input]))[0];
}

/** قفل وفحص مجموعةٍ كاملة باستعلامين مرتّبين؛ هذا هو مسار الموجة عالي الأداء. */
export async function lockAndCheckCostRevaluationSnapshots(
  tx: Tx,
  inputs: Array<{
    variantId: number;
    expectedOldCost: string;
    expectedBranchQuantities: BranchQuantitySnapshot[];
    actor: Actor & { isOwner?: boolean | null };
    authorityVerb: string;
  }>,
): Promise<CostRevaluationSnapshotCheck[]> {
  if (inputs.length === 0) return [];
  const ordered = [...inputs].sort((a, b) => a.variantId - b.variantId);
  const variantIds = ordered.map((row) => row.variantId);
  const scope = await lockEconomicInventoryScope(tx, variantIds);
  const variantById = new Map<number, { costPrice: string | null; productActive: boolean; variantActive: boolean; isConsignment: boolean; isBundle: boolean; isService: boolean }>();
  const stockByVariant = new Map<number, BranchQuantitySnapshot[]>();
  for (const id of variantIds) {
    const { variant, positions } = await readEconomicOwnedPositions(tx, scope, id);
    variantById.set(id, { costPrice: variant.costPrice, productActive: variant.product.isActive === true, variantActive: variant.isActive === true, isConsignment: variant.product.isConsignment, isBundle: variant.product.isBundle, isService: variant.product.isService });
    stockByVariant.set(id, positions.map(p => ({ branchId: p.branchId, quantity: p.ownedQuantity })).filter(p => p.quantity !== 0));
  }

  return ordered.map((input): CostRevaluationSnapshotCheck => {
    const variant = variantById.get(input.variantId);
    const liveRows = stockByVariant.get(input.variantId) ?? [];
    if (!variant) {
      return {
        ok: false,
        variantId: input.variantId,
        reason: "INELIGIBLE",
        message: "المتغيّر لم يعد موجوداً",
      };
    }
    const liveCost = round2(money(variant.costPrice ?? "0"));
    const actual = { cost: liveCost.toFixed(2), branchQuantities: liveRows };
    if (!variant.productActive || !variant.variantActive) {
      return {
        ok: false,
        variantId: input.variantId,
        reason: "INELIGIBLE",
        message: "صار الصنف أو المنتج غير نشط بعد إنشاء المستند",
        actual,
      };
    }
    if (variant.isConsignment || variant.isBundle || variant.isService) {
      const kind = variant.isConsignment
        ? "بضاعة أمانة"
        : variant.isBundle
          ? "بكجاً وتكلفته مشتقة من مكوّناته"
          : "منتجاً خدمياً";
      return {
        ok: false,
        variantId: input.variantId,
        reason: "INELIGIBLE",
        message: `صار الصنف ${kind} بعد إنشاء المستند`,
        actual,
      };
    }
    try {
      assertCostRevaluationBranchAuthority(
        liveRows,
        input.actor,
        input.authorityVerb,
      );
    } catch (error) {
      return {
        ok: false,
        variantId: input.variantId,
        reason: "INELIGIBLE",
        message:
          error instanceof Error
            ? error.message
            : "لا توجد صلاحية على أرصدة الفروع",
        actual,
      };
    }

    const expectedCost = round2(money(input.expectedOldCost));
    if (!liveCost.equals(expectedCost)) {
      return {
        ok: false,
        variantId: input.variantId,
        reason: "COST_DRIFT",
        message: `تغيّرت تكلفة الصنف منذ إنشاء المستند (كانت ${expectedCost.toFixed(2)}، الآن ${liveCost.toFixed(2)})`,
        actual,
      };
    }
    if (!sameBranchQuantitySnapshot(input.expectedBranchQuantities, liveRows)) {
      return {
        ok: false,
        variantId: input.variantId,
        reason: "QUANTITY_DRIFT",
        message: `تغيّرت كميّات الصنف منذ إنشاء المستند (كانت ${totalBranchQuantity(input.expectedBranchQuantities)}، الآن ${totalBranchQuantity(liveRows)})`,
        actual,
      };
    }

    return {
      ok: true,
      target: {
        variantId: input.variantId,
        oldCost: liveCost,
        branchQuantities: liveRows,
      },
    };
  });
}

export async function postLockedCostRevaluation(
  tx: Tx,
  target: LockedCostRevaluationTarget,
  input: {
    newCost: string;
    purpose: CostRevaluationPurpose;
    reason: string;
    actor: Actor;
    requestedBy: number | null;
    sourceType: "REQUEST" | "WAVE";
    sourceId: number;
    waveItemId?: number | null;
  },
): Promise<{ postedEntries: number; totalValueDelta: string }> {
  const newCost = round2(money(input.newCost));
  const perUnitDelta = round2(newCost.minus(target.oldCost));

  await tx
    .update(productVariants)
    .set({ costPrice: toDbMoney(newCost) })
    .where(eq(productVariants.id, target.variantId));

  await logAuditTx(
    tx,
    {
      userId: input.actor.userId,
      branchId: input.actor.branchId > 0 ? input.actor.branchId : null,
    },
    {
      action:
        input.sourceType === "WAVE"
          ? "product.costWaveRevaluation"
          : "product.costRevaluation",
      entityType: "productVariant",
      entityId: String(target.variantId),
      oldValue: { costPrice: target.oldCost.toFixed(2) },
      newValue: {
        costPrice: newCost.toFixed(2),
        purpose: input.purpose,
        reason: input.reason,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        waveItemId: input.waveItemId ?? null,
        requestedBy: input.requestedBy,
      },
    },
  );

  let postedEntries = 0;
  let totalDelta = new Decimal(0);
  for (const row of target.branchQuantities) {
    const delta = round2(perUnitDelta.times(row.quantity));
    if (delta.isZero()) continue;
    const gain = delta.isPositive();
    const absoluteDelta = delta.abs();
    // قرار المالك ١٣/٩: فروق التكلفة تسويةٌ رأسمالية مخصّصة لإعادة تقييم المخزون،
    // وليست إيراداً أو خسارة تشغيلية. يبقى الحساب نفسه للزيادة والانخفاض بعكس الجهة.
    const sourceComponents = gain
      ? {
          roleDebits: { INVENTORY: absoluteDelta },
          roleCredits: { INVENTORY_REVALUATION: absoluteDelta },
        }
      : {
          roleDebits: { INVENTORY_REVALUATION: absoluteDelta },
          roleCredits: { INVENTORY: absoluteDelta },
        };
    const sourceLabel = input.sourceType === "WAVE" ? "موجة تكلفة" : "طلب";
    const dedupePrefix =
      input.sourceType === "WAVE" ? "COST_WAVE" : "COST_REVAL";
    const dedupeKey =
      input.sourceType === "WAVE"
        ? `${dedupePrefix}:${input.sourceId}:${target.variantId}:${row.branchId}`
        : `${dedupePrefix}:${input.sourceId}:${row.branchId}`;

    await postEntry(tx, {
      entryType: "ADJUST",
      branchId: row.branchId,
      cost: delta.neg(),
      profit: delta,
      amount: money(0),
      dedupeKey,
      notes: `إعادة تقييم تكلفة (${sourceLabel} #${input.sourceId}، ${input.purpose === "IMPAIRMENT" ? "هبوط قيمة" : "تصحيح تكلفة"}) — ${input.reason}`,
      postingIntent: gain
        ? createPostingIntent(
            "ADJUST_INVENTORY_REVALUATION_GAIN",
            "ADJUST",
            [
              debitLine("INVENTORY", absoluteDelta),
              creditLine("INVENTORY_REVALUATION", absoluteDelta),
            ],
            sourceComponents,
          )
        : createPostingIntent(
            "ADJUST_INVENTORY_REVALUATION_LOSS",
            "ADJUST",
            [
              debitLine("INVENTORY_REVALUATION", absoluteDelta),
              creditLine("INVENTORY", absoluteDelta),
            ],
            sourceComponents,
          ),
      postingSourceComponents: sourceComponents,
    });
    postedEntries += 1;
    totalDelta = totalDelta.plus(delta);
  }

  await syncBundlesContainingComponents(tx, [target.variantId]);

  return {
    postedEntries,
    totalValueDelta: round2(totalDelta).toFixed(2),
  };
}
