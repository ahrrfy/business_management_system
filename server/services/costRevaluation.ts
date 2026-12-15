import { lockEconomicInventoryScope, readEconomicOwnedPositions } from "./inventory/economicOwnership";
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { eq, sql } from "drizzle-orm";
import { branchStock, productVariants, products } from "../../drizzle/schema";
import { logAuditTx } from "./auditService";
import type { Tx } from "../db";
import { canCrossBranches } from "../lib/branchAuthority";
import { rethrowIfTransactionFatal } from "../lib/txFatalError";
import { createPostingIntent, creditLine, debitLine } from "./accounting/postingEngine";
import { postEntry } from "./ledgerService";
import { money, round2 } from "./money";

type CostRevaluationActor = {
  userId: number;
  branchId?: number | null;
  role?: string | null;
  isOwner?: boolean | null;
};

/**
 * A catalog-anomaly row is immutable source evidence for an exact reversal. Unlike a
 * free-form catalog edit, it may post the owned-stock value delta directly because the
 * old/new pair and the source id are already recorded and the reversal is independently
 * audited. Other callers stay fail-closed and must use the maker/checker request flow.
 */
export type GovernedCostRevaluationSource = {
  kind: "CATALOG_ANOMALY_REVERT";
  anomalyLogId: number;
};

/**
 * Manual catalog cost edits are not a documented inventory-revaluation source.
 *
 * - Receipt/WAVG changes are accounted for by the purchase-receipt path.
 * - Approved stocktake changes are accounted for by the stocktake path.
 * - Consignment share edits and edits with no owned stock are audit-only.
 * - An owned item with non-zero stock fails closed here: free `reason` text is not an
 *   accounting purpose and must never manufacture generic revenue or loss. The governed
 *   path is `inventory/costRevaluationRequest.ts` — an explicit document (purpose +
 *   counter-account + second approver) that posts `Δcost × qty` per branch, and therefore
 *   inherits the period lock through `postEntry`.
 *
 * The caller invokes this **before** the catalog update in the same transaction. This
 * function owns the canonical `productVariants -> branchStock` lock order used by WAVG,
 * verifies that `oldCost` is still live, and leaves the variant row locked for the caller's
 * update. A rejection rolls back both the attempted change and this audit event.
 */
export async function postCostRevaluation(
  tx: Tx,
  variantId: number,
  oldCost: string | number | Decimal | null | undefined,
  newCost: string | number | Decimal | null | undefined,
  actor: CostRevaluationActor,
  reason?: string | null,
  governedSource?: GovernedCostRevaluationSource,
): Promise<void> {
  const delta = money(newCost ?? 0).minus(money(oldCost ?? 0));

  const scope = await lockEconomicInventoryScope(tx, [variantId]);
  const current = await readEconomicOwnedPositions(tx, scope, variantId);
  const pv = { costPrice: current.variant.costPrice, isConsignment: current.variant.product.isConsignment };
  const rows = current.positions.map(p => ({ branchId: p.branchId, quantity: p.ownedQuantity }));

  const expectedOldCost = money(oldCost ?? 0);
  const liveCost = money(pv.costPrice ?? 0);
  if (!liveCost.equals(expectedOldCost)) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        `تغيّرت تكلفة الصنف أثناء التعديل (كانت ${expectedOldCost.toFixed(2)}، الآن ${liveCost.toFixed(2)}) — ` +
        "أعد فتح الصنف كي لا تُطمس تكلفة WAVG أحدث",
    });
  }
  // حتى حين لا تتغيّر التكلفة، يجب الوصول إلى هذا القفل والتحقق: شاشات المنتج تكتب
  // costPrice ضمن ترويسة المتغيّر، والخروج المبكر قبل القفل قد يطمس WAVG متزامناً بقيمة قديمة.
  if (delta.isZero()) return;

  try {
    await tx.execute(sql`SET @app_user_id = ${actor.userId}`);
  } catch (err) {
    rethrowIfTransactionFatal(err);
    if (process.env.NODE_ENV !== "test") throw err;
  }

  // تدقيق ٢٧/٧ (تكملة H3/H4 تحت WAVG): أثرٌ **مُدقَّقٌ مُهيكَل** لتغيير التكلفة اليدويّ (قبل/بعد) على
  // حقلٍ ماليٍّ حسّاس. يُكتَب **داخل المعاملة** فيرتدّ التعديلُ إن فشل
  // السجلّ (ضابطٌ حاكمٌ لا يجوز نجاحه بلا أثر)، ويسبق فحص الأمانة كي يُدقَّق تعديلُ «حصّة المودِع» أيضاً
  // (وإن استُثني من قيد إعادة التقييم). الاستدعاء محصورٌ بمساري التعديل اليدويّ وعكس سجلّ
  // شذوذٍ موثّق، لا بتحديث WAVG الآليّ.
  //  • branchId: فرعُ الفاعل — كي تظهر هذه السجلّات تحت فلتر الفرع في auditRouter.list (Codex).
  //  • reason: سبب تغيير التكلفة الإلزاميّ للتغيّرات الكبيرة (assertCostChangeReasonOrThrow) — يُلتقَط
  //    هنا كي يكون السجلّ مكتفياً بذاته (لا يلزم تقاطعُه مع سجلّ product.update).
  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: actor.branchId ?? null },
    {
      action: "product.costChange",
      entityType: "productVariant",
      entityId: String(variantId),
      oldValue: { costPrice: liveCost.toFixed(2) },
      newValue: { costPrice: money(newCost ?? 0).toFixed(2), reason: reason?.trim() || null },
    },
  );

  // بضاعة الأمانة مستثناةٌ من أصل المخزون في الميزانية (isConsignment=false) — ليست ملك المكتبة،
  // فتعديل «حصّة المودِع» ليس إعادة تقييمٍ لأصلٍ لدينا ⇒ لا قيد (وإلّا سطرُ ربح/خسارةٍ بلا أصلٍ مقابل).
  if (pv.isConsignment) return;

  // وجود أي رصيد غير صفري يعني أن تعديل التكلفة سيغيّر أصل المخزون. التعديل اليدوي يبقى
  // مغلقاً؛ المصدر الموثّق الوحيد هنا هو عكس سجلّ شذوذ بعينه، فيُرحّل فرق القيمة لكل فرع.
  const stockedRows = rows.filter((row) => Number(row.quantity ?? 0) !== 0);
  if (stockedRows.length === 0) return;
  if (!governedSource) {
    // `reason` is free audit text, not an accounting purpose or a controlled
    // counter-account. Treating every upward edit as revenue and every downward
    // edit as loss manufactures P&L without source evidence. Receipt/WAVG and
    // stocktake approval retain their own documented posting paths; the manual editor
    // stays fail-closed — and now names the governed alternative instead of dead-ending
    // (there was previously no way at all to correct a wrong cost on a stocked item).
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "لا تُعدَّل تكلفة صنفٍ مملوك له رصيد من هنا: تغييرها يحرّك أصل المخزون بلا قيدٍ مقابل. استعمل «إعادة تقييم التكلفة» من شاشة المخزون (غرضٌ محاسبيّ + سببٌ مكتوب + اعتماد مديرٍ ثانٍ)، أو استلامَ شراءٍ إن كانت التكلفة تتغيّر بشراءٍ فعليّ.",
    });
  }

  if (!canCrossBranches(actor)) {
    const foreignStock = stockedRows.some(
      (row) => Number(row.branchId) !== Number(actor.branchId),
    );
    if (foreignStock) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر استعادة التكلفة",
          why: "التكلفة عامّة لكل الفروع، ولهذا الصنف رصيدٌ في فرعٍ آخر — فالاستعادة تُغيّر تقييمَ مخزونٍ لا تراه أنت",
          doThis: "اطلب من الإدارة تنفيذ الاستعادة — صلاحيتُها وحدها تعبُر الفروع",
        }),
      });
    }
  }

  for (const row of stockedRows) {
    const valueDelta = round2(delta.times(Number(row.quantity)));
    if (valueDelta.isZero()) continue;
    const gain = valueDelta.isPositive();
    const absoluteDelta = valueDelta.abs();
    // إعادة تقييم التكلفة تُقيَّد في حساب تسويةٍ مخصَّص (INVENTORY_REVALUATION) لا في إيرادات/خسائر
    // التشغيل (قرار المالك ١٣/٩ عن تدقيق م١): مكسبٌ ⇒ دائن التسوية، خسارةٌ ⇒ مدين التسوية.
    const postingSourceComponents = gain
      ? { roleDebits: { INVENTORY: absoluteDelta }, roleCredits: { INVENTORY_REVALUATION: absoluteDelta } }
      : { roleDebits: { INVENTORY_REVALUATION: absoluteDelta }, roleCredits: { INVENTORY: absoluteDelta } };

    await postEntry(tx, {
      entryType: "ADJUST",
      branchId: Number(row.branchId),
      cost: valueDelta.neg(),
      profit: valueDelta,
      amount: money(0),
      dedupeKey: `COST_REVAL:ANOMALY_REVERT:${governedSource.anomalyLogId}:${row.branchId}`,
      notes: `عكس شذوذ تكلفة #${governedSource.anomalyLogId} — ${reason?.trim() || "استعادة تكلفة سابقة"}`,
      createdBy: actor.userId,
      postingIntent: gain
        ? createPostingIntent(
          "ADJUST_INVENTORY_REVALUATION_GAIN",
          "ADJUST",
          [debitLine("INVENTORY", absoluteDelta), creditLine("INVENTORY_REVALUATION", absoluteDelta)],
          postingSourceComponents,
        )
        : createPostingIntent(
          "ADJUST_INVENTORY_REVALUATION_LOSS",
          "ADJUST",
          [debitLine("INVENTORY_REVALUATION", absoluteDelta), creditLine("INVENTORY", absoluteDelta)],
          postingSourceComponents,
        ),
      postingSourceComponents,
    });
  }
}

export async function syncLatestPriceAnomalyLogTx(
  tx: Tx,
  variantId: number,
  actorUserId: number,
  reason?: string | null,
): Promise<void> {
  const cleanReason = reason?.trim() || null;
  try {
    await tx.execute(sql`
      UPDATE priceAnomalyLog
      SET actorUserId = COALESCE(actorUserId, ${actorUserId}),
          reason = COALESCE(reason, ${cleanReason})
      WHERE variantId = ${variantId}
        AND changeKind = 'cost'
      ORDER BY id DESC
      LIMIT 1
    `);
  } catch (err) {
    rethrowIfTransactionFatal(err);
    const code =
      (err as { code?: string; cause?: { code?: string } } | null)?.code ??
      (err as { cause?: { code?: string } } | null)?.cause?.code;
    if (process.env.NODE_ENV === "test" && code === "ER_NO_SUCH_TABLE") return;
    throw err;
  }
}
