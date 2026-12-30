import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import {
  branchStock,
  consignmentNoteLines,
  customerContractPrices,
  expenseStockItems,
  giftVoucherLines,
  giftVouchers,
  goodsReceiptItems,
  inventoryMovements,
  invoiceItems,
  priceChangeLog,
  productImages,
  productPrices,
  productUnitBarcodes,
  productUnits,
  productVariants,
  productionLines,
  productionRecipes,
  products,
  purchaseOrderItems,
  purchaseOrders,
  purchaseRequisitionItems,
  purchaseRequisitions,
  purchaseReturnItems,
  quotationItems,
  quotations,
  receptionDraftLines,
  receptionDrafts,
  stocktakeItems,
  stocktakeSessions,
  supplierInvoiceLines,
  variantBranchThresholds,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { canonicalizeBarcodeForStorage, canonicalizeBarcodeInput } from "@shared/barcodeNormalize";
import { checkVariantSanity, type UnitPricing } from "@shared/priceSanity";
import { multiplyQuantities, subtractQuantities, toDbQuantity } from "@shared/quantity";
import { normalizeVariantDimension } from "@shared/variantCombination";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { extractInsertId } from "../../lib/insertId";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { baghdadTodayUtcRange } from "../businessDay";
import { syncLatestPriceAnomalyLogTx } from "../costRevaluation";
import { lockEconomicInventoryScope, readEconomicOwnedPositions } from "../inventory/economicOwnership";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import type { PriceTier } from "../pricing";
import { requireDb, withTx, type Actor } from "../tx";
import { acquireCatalogBarcodeWriteLock, findBarcodeClashes } from "./barcodeAliases";
import { assertNoOpenDeactivationCommitmentsTx } from "./openCommitments";
import {
  assertVariantSanityOrThrow,
  isUnitIdentityUsed,
  loadProductForUpdateOrThrow,
  lockUnitsAndAssertNoActiveOnlineOrderChanges,
  lockVariantsForUpdate,
  logUnitPriceChanges,
  snapshotProductBeforeUpdate,
} from "./productUpdateGuards";
import { assertValidUnitFactors } from "./unitFactors";

function parsePackFactor(raw: string, unitLabel: string): number {
  const trimmed = (raw ?? "").trim();
  assertValidUnitFactors([{ unitName: unitLabel, conversionFactor: trimmed, isBaseUnit: false }]);
  return Number(trimmed);
}

export interface UnitTierPriceInput {
  priceTier: PriceTier;
  price: string;
}

function makeRetiredSplitSku(baseSku: string, variantId: number): string {
  const suffix = `-OLD-${variantId}`;
  const maxBase = Math.max(1, 60 - suffix.length);
  return `${baseSku.slice(0, maxBase)}${suffix}`;
}

async function assertNoOpenPurchaseOrdersForVariantsTx(tx: Tx, variantIds: number[]): Promise<void> {
  if (!variantIds.length) return;
  const [openPo] = await tx
    .select({ poNumber: purchaseOrders.poNumber, status: purchaseOrders.status })
    .from(purchaseOrderItems)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderItems.purchaseOrderId))
    .where(
      and(
        inArray(purchaseOrderItems.variantId, variantIds),
        notInArray(purchaseOrders.status, ["RECEIVED", "SHORT_CLOSED", "CANCELLED"]),
      ),
    )
    .limit(1);
  if (openPo) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تفكيك وحدة الأساس أثناء وجود أمر شراء مفتوح",
        why: `الصنف مرتبط بأمر شراء مفتوح (${openPo.poNumber}) لم يكتمل استلامه وإقفاله بعد`,
        doThis: "استلم أو أغلق أمر الشراء المفتوح أولاً ثم أعد تنفيذ تفكيك الوحدة",
      }),
    });
  }
}

async function hasHistoricalReversibleDocumentsTx(
  tx: Tx,
  variantId: number,
  unitIds: number[],
): Promise<boolean> {
  const [
    invLine,
    grnLine,
    prodLine,
    woMatLine,
    woBaseLine,
    giftLine,
    expLine,
    consignLine,
    purRetLine,
    supInvLine,
    histMove,
  ] = await Promise.all([
    tx.select({ id: invoiceItems.id }).from(invoiceItems).where(eq(invoiceItems.variantId, variantId)).limit(1),
    tx.select({ id: goodsReceiptItems.id }).from(goodsReceiptItems).where(eq(goodsReceiptItems.variantId, variantId)).limit(1),
    tx.select({ id: productionLines.id }).from(productionLines).where(eq(productionLines.variantId, variantId)).limit(1),
    tx.select({ id: workOrderMaterials.id }).from(workOrderMaterials).where(eq(workOrderMaterials.variantId, variantId)).limit(1),
    tx.select({ id: workOrders.id }).from(workOrders).where(eq(workOrders.baseVariantId, variantId)).limit(1),
    tx.select({ id: giftVoucherLines.id }).from(giftVoucherLines).where(eq(giftVoucherLines.variantId, variantId)).limit(1),
    tx.select({ id: expenseStockItems.id }).from(expenseStockItems).where(eq(expenseStockItems.variantId, variantId)).limit(1),
    tx.select({ id: consignmentNoteLines.id }).from(consignmentNoteLines).where(eq(consignmentNoteLines.variantId, variantId)).limit(1),
    tx.select({ id: purchaseReturnItems.id }).from(purchaseReturnItems).where(eq(purchaseReturnItems.variantId, variantId)).limit(1),
    tx.select({ id: supplierInvoiceLines.id }).from(supplierInvoiceLines).where(eq(supplierInvoiceLines.variantId, variantId)).limit(1),
    tx
      .select({ id: inventoryMovements.id })
      .from(inventoryMovements)
      .where(
        and(
          eq(inventoryMovements.variantId, variantId),
          sql`COALESCE(${inventoryMovements.referenceType}, '') NOT IN ('OPENING', 'UNIT_SPLIT')`,
        ),
      )
      .limit(1),
  ]);
  if (
    invLine[0] ||
    grnLine[0] ||
    prodLine[0] ||
    woMatLine[0] ||
    woBaseLine[0] ||
    giftLine[0] ||
    expLine[0] ||
    consignLine[0] ||
    purRetLine[0] ||
    supInvLine[0] ||
    histMove[0]
  ) {
    return true;
  }
  for (const uid of unitIds) {
    if (await isUnitIdentityUsed(tx, uid)) return true;
  }
  return false;
}

async function assertNoActiveStocktakeForVariantsTx(tx: Tx, variantIds: number[]): Promise<void> {
  if (!variantIds.length) return;
  const [active] = await tx
    .select({ code: stocktakeSessions.code, status: stocktakeSessions.status })
    .from(stocktakeSessions)
    .innerJoin(stocktakeItems, eq(stocktakeSessions.id, stocktakeItems.sessionId))
    .where(
      and(
        inArray(stocktakeItems.variantId, variantIds),
        inArray(stocktakeSessions.status, ["COUNTING", "REVIEW"]),
      ),
    )
    .limit(1);
  if (active) {
    const phase = active.status === "COUNTING" ? "مرحلة العدّ" : "مرحلة المراجعة";
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تعديل وحدات الصنف أثناء الجرد النشط",
        why: `الصنف مدرج في جلسة جرد نشطة (${active.code}) في ${phase}`,
        doThis: "اعتمد جلسة الجرد أو ألغِها أولاً ثم أعد تعديل الوحدات",
      }),
    });
  }
}

function normalizePriceRows(prices: ReadonlyArray<UnitTierPriceInput>, unitLabel: string): Array<{ priceTier: PriceTier; price: string }> {
  const seen = new Set<PriceTier>();
  const out: Array<{ priceTier: PriceTier; price: string }> = [];
  for (const row of prices) {
    const raw = (row.price ?? "").trim();
    if (!raw) continue;
    if (seen.has(row.priceTier)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `فئة السعر مكرّرة للوحدة «${unitLabel}»`,
          why: "أُرسلت نفس فئة السعر أكثر من مرّة لنفس الوحدة",
          doThis: "أبقِ سعراً واحداً فقط لكل فئة (مفرد، جملة، مؤسسات ودوائر) ثم أعد الحفظ",
        }),
      });
    }
    seen.add(row.priceTier);
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `قيمة سعر غير صالحة للوحدة «${unitLabel}»`,
          why: `القيمة المدخلة (${raw}) ليست رقماً مالياً صحيحاً`,
          doThis: "أدخل السعر بالأرقام الموجبة فقط (مثال: 1500 أو 12000) ثم أعد الحفظ",
        }),
      });
    }
    const dec = new Decimal(raw);
    if (!dec.isFinite() || dec.isNegative()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `سعر الوحدة «${unitLabel}» غير مقبول`,
          why: "لا يُسمح بإدخال سعر بيع سالب أو غير منتهٍ",
          doThis: "أدخل سعراً موجباً أكبر من صفر ثم أعد الحفظ",
        }),
      });
    }
    out.push({ priceTier: row.priceTier, price: toDbMoney(dec) });
  }
  const retail = out.find((p) => p.priceTier === "RETAIL");
  if (!retail || new Decimal(retail.price).lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `سعر البيع المفرد مطلوب للوحدة «${unitLabel}»`,
        why: "لا يمكن حفظ وحدة بيع نشطة بسعر مفرد صفري أو فارغ",
        doThis: "أدخل سعر المفرد للوحدة ثم أعد الحفظ",
      }),
    });
  }
  return out;
}

async function replaceUnitPricesTx(
  tx: Tx,
  unitId: number,
  prices: ReadonlyArray<{ priceTier: PriceTier; price: string }>,
  actor: Actor,
  reason?: string,
): Promise<void> {
  const existing = await tx
    .select({ priceTier: productPrices.priceTier, price: productPrices.price })
    .from(productPrices)
    .where(eq(productPrices.productUnitId, unitId));
  const previousByTier = new Map(existing.map((r) => [String(r.priceTier), String(r.price)]));
  await logUnitPriceChanges(tx, {
    productUnitId: unitId,
    previousByTier,
    next: prices,
    actor,
    reason,
  });
  await tx.delete(productPrices).where(eq(productPrices.productUnitId, unitId));
  if (prices.length) {
    await tx.insert(productPrices).values(
      prices.map((p) => ({
        productUnitId: unitId,
        priceTier: p.priceTier,
        price: p.price,
      })),
    );
  }
}

/** 1) تصحيح اسم أي وحدة (أساس أو عبوة فرعية) في مكانها مع الحفاظ على معرفها وتاريخها. */
export async function renameProductUnit(
  input: {
    productId: number;
    oldUnitName: string;
    newUnitName: string;
    reason?: string | null;
  },
  actor: Actor,
): Promise<{ renamedCount: number }> {
  const oldTrimmed = input.oldUnitName.trim();
  const newTrimmed = input.newUnitName.trim();
  if (!oldTrimmed || !newTrimmed) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "اسم الوحدة القديم والجديد مطلوبان",
        why: "أحد حقلي اسم الوحدة الحالي أو الاسم الجديد فارغ",
        doThis: "اختر الوحدة المراد تصحيحها واكتب الاسم الجديد بوضوح ثم اضغط حفظ",
      }),
    });
  }
  const oldNorm = normalizeVariantDimension(oldTrimmed) || oldTrimmed;
  const newNorm = normalizeVariantDimension(newTrimmed) || newTrimmed;
  if (oldNorm === newNorm && oldTrimmed === newTrimmed) {
    return { renamedCount: 0 };
  }

  return withTx(async (tx) => {
    await loadProductForUpdateOrThrow(tx, input.productId);
    const variants = await tx
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(eq(productVariants.productId, input.productId));
    const variantIds = variants.map((v) => Number(v.id));
    if (!variantIds.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تعديل وحدات الصنف",
          why: "لا توجد أي متغيّرات مسجّلة تحت هذا الصنف",
          doThis: "أضف متغيّراً أساسياً واحداً على الأقل من صفحة تعديل الصنف ثم أعد المحاولة",
        }),
      });
    }
    const units = await tx
      .select()
      .from(productUnits)
      .where(inArray(productUnits.variantId, variantIds));
    await lockUnitsAndAssertNoActiveOnlineOrderChanges(
      tx,
      units.map((u) => Number(u.id)),
      () => false,
    );
    await lockVariantsForUpdate(tx, variantIds);
    await assertNoActiveStocktakeForVariantsTx(tx, variantIds);

    const activeUnits = units.filter((u) => u.isActive !== false);
    const targets = activeUnits.filter(
      (u) => (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === oldNorm,
    );
    if (!targets.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `لم يُعثر على الوحدة «${oldTrimmed}»`,
          why: "هذه الوحدة غير موجودة حالياً ضمن الوحدات النشطة للصنف",
          doThis: "حدّث الصفحة واختر اسم الوحدة النشطة الظاهرة في القائمة",
        }),
      });
    }
    const targetIds = new Set(targets.map((u) => Number(u.id)));
    const collision = activeUnits.find(
      (u) =>
        !targetIds.has(Number(u.id)) &&
        (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === newNorm,
    );
    if (collision) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `الاسم «${collision.unitName}» مستخدم مسبقاً على نفس الصنف`,
          why: "لا يمكن وجود وحدتين نشطتين بنفس الاسم داخل الصنف الواحد",
          doThis: "اختر اسماً مميّزاً للوحدة (مثل قطعة أو درزن أو كرتون) أو عدّل الوحدة الأخرى أولاً",
        }),
      });
    }

    const reasonText =
      input.reason?.trim() || `تعديل اسم الوحدة من «${oldTrimmed}» إلى «${newTrimmed}»`;
    await snapshotProductBeforeUpdate(tx, input.productId, reasonText, actor);

    for (const target of targets) {
      await tx
        .update(productUnits)
        .set({ unitName: newTrimmed })
        .where(eq(productUnits.id, Number(target.id)));
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId ?? null },
      {
        action: "product.unit.rename",
        entityType: "product",
        entityId: String(input.productId),
        oldValue: { unitName: oldTrimmed },
        newValue: { unitName: newTrimmed, renamedCount: targets.length, reason: reasonText },
      },
    );
    return { renamedCount: targets.length };
  });
}

/** 2) تعديل/استبدال عبوة فرعية (عدد القطع بالعبوة + السعر + الباركود) بأمان حتى بعد وجود فواتير سابقة. */
export async function supersedeSubUnit(
  input: {
    productId: number;
    targetUnitName: string;
    newUnitName: string;
    newConversionFactor: string;
    isStoreSaleUnit?: boolean;
    prices: UnitTierPriceInput[];
    unitBarcodes?: Record<string, string>;
    reason?: string | null;
    canSeeCost?: boolean;
  },
  actor: Actor,
): Promise<{ updatedInPlace: number; superseded: number; deactivatedContractPrices: number }> {
  const targetTrimmed = input.targetUnitName.trim();
  const nextName = input.newUnitName.trim();
  if (!targetTrimmed || !nextName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "اسم العبوة الفرعية مطلوب",
        why: "لم يُحدَّد اسم العبوة الحالية أو اسمها الجديد",
        doThis: "اختر العبوة الفرعية من القائمة وأدخل اسمها الصحيح ثم أعد الحفظ",
      }),
    });
  }
  const factorNum = parsePackFactor(
    input.newConversionFactor,
    nextName,
  );
  if (factorNum <= 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `عدد القطع بالعبوة «${nextName}» يجب أن يكون أكبر من 1`,
        why: "المعامل 1 محجوز لوحدة الأساس الأصغر (القطعة)",
        doThis: "أدخل عدد القطع الصحيح داخل العبوة (مثل 6 أو 12 أو 24)",
      }),
    });
  }
  const normalizedPrices = normalizePriceRows(input.prices, nextName);

  return withTx(async (tx) => {
    await acquireCatalogBarcodeWriteLock(tx);
    await loadProductForUpdateOrThrow(tx, input.productId);
    const variants = await tx
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.productId, input.productId), eq(productVariants.isActive, true)));
    const variantIds = variants.map((v) => Number(v.id));
    if (!variantIds.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تعديل وحدات الصنف",
          why: "لا توجد أي متغيّرات نشطة مسجّلة تحت هذا الصنف",
          doThis: "فعّل متغيّراً أساسياً واحداً على الأقل من صفحة تعديل الصنف ثم أعد المحاولة",
        }),
      });
    }
    const allUnits = await tx
      .select()
      .from(productUnits)
      .where(inArray(productUnits.variantId, variantIds));
    const targetNorm = normalizeVariantDimension(targetTrimmed) || targetTrimmed;
    const nextNorm = normalizeVariantDimension(nextName) || nextName;
    const protectedTargetIds = new Set(
      allUnits
        .filter(
          (u) =>
            u.isActive !== false &&
            !u.isBaseUnit &&
            (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === targetNorm,
        )
        .map((u) => Number(u.id)),
    );

    await lockUnitsAndAssertNoActiveOnlineOrderChanges(
      tx,
      allUnits.map((u) => Number(u.id)),
      (u) => protectedTargetIds.has(Number(u.id)),
    );
    await lockVariantsForUpdate(tx, variantIds);
    await assertNoActiveStocktakeForVariantsTx(tx, variantIds);

    const activeUnits = allUnits.filter((u) => u.isActive !== false);
    const baseUnitsByVariant = new Map(
      activeUnits.filter((u) => u.isBaseUnit).map((u) => [Number(u.variantId), u]),
    );
    const baseUnitIds = Array.from(baseUnitsByVariant.values()).map((u) => Number(u.id));
    const basePriceRows = baseUnitIds.length
      ? await tx.select().from(productPrices).where(inArray(productPrices.productUnitId, baseUnitIds))
      : [];

    const targets = activeUnits.filter(
      (u) => (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === targetNorm,
    );
    if (!targets.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `لم يُعثر على العبوة «${targetTrimmed}»`,
          why: "العبوة المحدّدة غير موجودة ضمن الوحدات النشطة الحالية للصنف",
          doThis: "أغلق النافذة وأعد فتحها لتحديث قائمة العبوات النشطة ثم اختر العبوة الصحيحة",
        }),
      });
    }
    if (targets.some((u) => u.isBaseUnit)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `الوحدة «${targetTrimmed}» هي وحدة الأساس للصنف`,
          why: "لا يمكن تحويل وحدة الأساس إلى عبوة فرعية مباشرة دون تفكيك الرصيد والتكلفة",
          doThis: "استعمل أداة «تفكيك وتصحيح وحدة الأساس إلى وحدتين» من نفس النافذة",
        }),
      });
    }
    const targetIds = new Set(targets.map((u) => Number(u.id)));
    const collision = activeUnits.find(
      (u) =>
        !targetIds.has(Number(u.id)) &&
        (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === nextNorm,
    );
    if (collision) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `توجد وحدة نشطة أخرى باسم «${collision.unitName}»`,
          why: "لا يجوز تكرار اسم الوحدة النشطة مرتين على نفس الصنف",
          doThis: "استعمل اسماً مميّزاً لهذه العبوة (مثل باكيت 12 أو كرتون 24) ثم أعد الحفظ",
        }),
      });
    }

    // التحقق من سلامة التسعير للمتغيّرات النشطة الحاملة للعبوة المستهدفة فقط
    const targetedVariantIds = new Set(targets.map((u) => Number(u.variantId)));
    for (const v of variants) {
      if (v.isActive === false || !targetedVariantIds.has(Number(v.id))) continue;
      const baseUnit = baseUnitsByVariant.get(Number(v.id));
      const bPrices = basePriceRows.filter((pr) => Number(pr.productUnitId) === Number(baseUnit?.id));
      const priceOf = (rows: ReadonlyArray<{ priceTier: string; price: string }>, tier: PriceTier) =>
        rows.find((r) => r.priceTier === tier)?.price ?? null;
      const sanityUnits: UnitPricing[] = [];
      if (baseUnit) {
        sanityUnits.push({
          unitName: baseUnit.unitName,
          conversionFactor: "1",
          isBaseUnit: true,
          retail: priceOf(bPrices, "RETAIL"),
          wholesale: priceOf(bPrices, "WHOLESALE"),
          government: priceOf(bPrices, "GOVERNMENT"),
        });
      }
      sanityUnits.push({
        unitName: nextName,
        conversionFactor: String(factorNum),
        isBaseUnit: false,
        retail: priceOf(normalizedPrices, "RETAIL"),
        wholesale: priceOf(normalizedPrices, "WHOLESALE"),
        government: priceOf(normalizedPrices, "GOVERNMENT"),
      });
      assertVariantSanityOrThrow(v.color || v.sku, v.costPrice, sanityUnits, {
        redactCost: input.canSeeCost === false,
      });
    }

    const reasonText =
      input.reason?.trim() ||
      `تصحيح العبوة الفرعية «${targetTrimmed}» إلى «${nextName}» بمعامل ${factorNum}`;
    await snapshotProductBeforeUpdate(tx, input.productId, reasonText, actor);

    let updatedInPlace = 0;
    let superseded = 0;
    let deactivatedContractPrices = 0;

    for (const unit of targets) {
      const unitId = Number(unit.id);
      const variantKey = String(unit.variantId);
      const customBarcodeRaw =
        input.unitBarcodes && variantKey in input.unitBarcodes
          ? input.unitBarcodes[variantKey] ?? ""
          : unit.barcode ?? "";
      const desiredBarcodeInput = canonicalizeBarcodeInput(customBarcodeRaw);
      if (desiredBarcodeInput) {
        const clashes = await findBarcodeClashes(tx, [desiredBarcodeInput], {
          ignorePrimaryUnitIds: [unitId],
          forShare: true,
        });
        if (clashes[0]) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: `الباركود (${clashes[0].code}) محجوز لمادة أخرى`,
              why: `هذا الباركود مُسجَّل حالياً على «${clashes[0].takenBy}»`,
              doThis: "امسح باركوداً مختلفاً خاصاً بهذه العبوة أو حرّر الباركود من المادة الأخرى أولاً",
            }),
          });
        }
      }
      const nextBarcode = canonicalizeBarcodeForStorage(customBarcodeRaw);
      const nextStoreFlag = input.isStoreSaleUnit ?? Boolean(unit.isStoreSaleUnit);
      const sameFactor = new Decimal(unit.conversionFactor).eq(factorNum);
      const used = await isUnitIdentityUsed(tx, unitId);

      if (!used || sameFactor) {
        await tx
          .update(productUnits)
          .set({
            unitName: nextName,
            conversionFactor: String(factorNum),
            barcode: nextBarcode,
            isStoreSaleUnit: nextStoreFlag,
          })
          .where(eq(productUnits.id, unitId));
        await replaceUnitPricesTx(tx, unitId, normalizedPrices, actor);
        updatedInPlace++;
      } else {
        const [openDraft] = await tx
          .select({ id: receptionDrafts.id })
          .from(receptionDraftLines)
          .innerJoin(receptionDrafts, eq(receptionDraftLines.draftId, receptionDrafts.id))
          .where(
            and(
              eq(receptionDraftLines.productUnitId, unitId),
              eq(receptionDrafts.status, "OPEN"),
            ),
          )
          .limit(1);
        if (openDraft) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن استبدال معامل العبوة الفرعية لوجود مسوّدة استقبال مفتوحة عليها",
              why: `توجد مسوّدة استقبال مفتوحة (#${openDraft.id}) تستخدم هذه العبوة بمعاملها الحالي`,
              doThis: "أتمم مسوّدة الاستقبال المفتوحة أو احذفها أولاً ثم أعد تعديل معامل العبوة",
            }),
          });
        }
        const [openQuote] = await tx
          .select({ quoteNumber: quotations.quoteNumber })
          .from(quotationItems)
          .innerJoin(quotations, eq(quotationItems.quotationId, quotations.id))
          .where(
            and(
              eq(quotationItems.productUnitId, unitId),
              inArray(quotations.status, ["DRAFT", "SENT", "ACCEPTED"]),
            ),
          )
          .limit(1);
        if (openQuote) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن استبدال معامل العبوة الفرعية لوجود عرض سعر مفتوح عليها",
              why: `يوجد عرض سعر مفتوح (${openQuote.quoteNumber}) يعتمد على هذه العبوة بمعاملها الحالي`,
              doThis: "حوّل عرض السعر إلى فاتورة أو أغلقه أولاً ثم أعد تعديل معامل العبوة",
            }),
          });
        }
        const [openReq] = await tx
          .select({ requisitionNumber: purchaseRequisitions.requisitionNumber })
          .from(purchaseRequisitionItems)
          .innerJoin(
            purchaseRequisitions,
            eq(purchaseRequisitionItems.requisitionId, purchaseRequisitions.id),
          )
          .where(
            and(
              eq(purchaseRequisitionItems.productUnitId, unitId),
              inArray(purchaseRequisitions.status, [
                "DRAFT",
                "SUBMITTED",
                "APPROVED",
                "PARTIALLY_ORDERED",
              ]),
            ),
          )
          .limit(1);
        if (openReq) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن استبدال معامل العبوة الفرعية لوجود طلب شراء مفتوح عليها",
              why: `يوجد طلب شراء مفتوح (${openReq.requisitionNumber}) يعتمد على هذه العبوة بمعاملها الحالي`,
              doThis: "أكمل أمر الشراء المرتبط بطلب الشراء أو أغلقه أولاً ثم أعد تعديل معامل العبوة",
            }),
          });
        }
        const [pendingGift] = await tx
          .select({ giftNumber: giftVouchers.giftNumber })
          .from(giftVoucherLines)
          .innerJoin(giftVouchers, eq(giftVoucherLines.giftVoucherId, giftVouchers.id))
          .where(
            and(
              eq(giftVoucherLines.productUnitId, unitId),
              inArray(giftVouchers.status, ["DRAFT", "PENDING_APPROVAL", "APPROVED"]),
            ),
          )
          .limit(1);
        if (pendingGift) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن استبدال معامل العبوة الفرعية لوجود سند هدية معلّق عليها",
              why: `يوجد سند هدية معلّق (${pendingGift.giftNumber}) يعتمد على هذه العبوة بمعاملها الحالي`,
              doThis: "اعتمد سند الهدية أو ألغِه أولاً ثم أعد تعديل معامل العبوة",
            }),
          });
        }
        await tx
          .update(productUnits)
          .set({
            barcode: null,
            isActive: false,
            isStoreSaleUnit: false,
          })
          .where(eq(productUnits.id, unitId));
        const ins = await tx.insert(productUnits).values({
          variantId: Number(unit.variantId),
          unitName: nextName,
          conversionFactor: String(factorNum),
          barcode: nextBarcode,
          isBaseUnit: false,
          isStoreSaleUnit: nextStoreFlag,
          isActive: true,
        });
        const newUnitId = extractInsertId(ins);
        await replaceUnitPricesTx(tx, newUnitId, normalizedPrices, actor);
        await tx
          .update(productUnitBarcodes)
          .set({ productUnitId: newUnitId })
          .where(eq(productUnitBarcodes.productUnitId, unitId));
        const activeContracts = await tx
          .select({ id: customerContractPrices.id })
          .from(customerContractPrices)
          .where(
            and(
              eq(customerContractPrices.productUnitId, unitId),
              eq(customerContractPrices.isActive, true),
            ),
          );
        if (activeContracts.length) {
          await tx
            .update(customerContractPrices)
            .set({ isActive: false })
            .where(inArray(customerContractPrices.id, activeContracts.map((c) => Number(c.id))));
          deactivatedContractPrices += activeContracts.length;
        }
        superseded++;
      }
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId ?? null },
      {
        action: "product.unit.supersede",
        entityType: "product",
        entityId: String(input.productId),
        oldValue: { unitName: targetTrimmed },
        newValue: {
          unitName: nextName,
          conversionFactor: factorNum,
          updatedInPlace,
          superseded,
          deactivatedContractPrices,
          reason: reasonText,
        },
      },
    );

    return { updatedInPlace, superseded, deactivatedContractPrices };
  });
}

export interface SplitBaseUnitPreviewBranchRow {
  branchId: number;
  variantId: number;
  sku: string;
  oldQuantity: number;
  newQuantity: number;
  oldValuationIqd: string;
  newValuationIqd: string;
  roundingResidualIqd: string;
}

export interface SplitBaseUnitPreviewResult {
  productId: number;
  productName: string;
  currentBaseUnitName: string;
  splitFactor: number;
  variants: Array<{
    variantId: number;
    sku: string;
    oldCostPrice: string;
    newCostPrice: string;
    currentBaseBarcode: string | null;
  }>;
  branchRows: SplitBaseUnitPreviewBranchRow[];
  totalOldValuationIqd: string;
  totalNewValuationIqd: string;
  totalRoundingResidualIqd: string;
  warnings: string[];
  redactedWarnings: string[];
}

/** 3-أ) معاينة حسابية كاملة لتفكيك وحدة الأساس إلى وحدتين (قطعة + عبوة) قبل التنفيذ. */
export async function previewSplitBaseUnit(input: {
  productId: number;
  splitFactor: string;
  newBaseUnitName: string;
  packUnitName: string;
  basePrices?: UnitTierPriceInput[];
  packPrices?: UnitTierPriceInput[];
}): Promise<SplitBaseUnitPreviewResult> {
  const factorNum = parsePackFactor(
    input.splitFactor,
    input.packUnitName.trim() || "العبوة",
  );
  if (factorNum <= 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عدد القطع للتفكيك غير صالح",
        why: `القيمة المدخلة (${factorNum}) يجب أن تكون 2 فأكثر لتفكيك العبوة إلى قطع`,
        doThis: "أدخل عدد القطع الفعلي داخل العبوة (مثل 6 أو 12 أو 24) لعرض المعاينة",
      }),
    });
  }
  const db = requireDb();
  const [p] = await db.select().from(products).where(eq(products.id, input.productId)).limit(1);
  if (!p) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الصنف المطلوب غير موجود",
        why: `لم يُعثر على سجل صنف بالمعرّف (#${input.productId})`,
        doThis: "ارجع إلى قائمة المواد وافتح صفحة الصنف من جديد",
      }),
    });
  }
  if (p.isService || p.isBundle) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تفكيك وحدة الأساس لا ينطبق على الخدمات أو البكجات",
        why: "الخدمات بلا رصيد مخزني، والبكجات تستمد أرصدتها من مكوّناتها المفردة",
        doThis: "عدّل مكوّنات البكج من قسم مكوّنات الحزمة أو صحّح اسم وحدة الخدمة من تبويب تصحيح الاسم",
      }),
    });
  }

  const variants = await db
    .select()
    .from(productVariants)
    .where(and(eq(productVariants.productId, input.productId), eq(productVariants.isActive, true)));
  const variantIds = variants.map((v) => Number(v.id));
  const units = variantIds.length
    ? await db.select().from(productUnits).where(inArray(productUnits.variantId, variantIds))
    : [];
  const stocks = variantIds.length
    ? await db.select().from(branchStock).where(inArray(branchStock.variantId, variantIds))
    : [];

  const firstBase = units.find((u) => u.isBaseUnit && u.isActive !== false);
  const currentBaseUnitName = firstBase?.unitName ?? "قطعة";

  let totalOld = money(0);
  let totalNew = money(0);
  const branchRows: SplitBaseUnitPreviewBranchRow[] = [];
  const variantPreviews: SplitBaseUnitPreviewResult["variants"] = [];
  const warnings: string[] = [];
  const redactedWarnings: string[] = [];

  for (const v of variants) {
    const oldCost = money(v.costPrice ?? 0);
    const newCost = round2(oldCost.div(factorNum));
    const baseUnit = units.find((u) => Number(u.variantId) === Number(v.id) && u.isBaseUnit);
    variantPreviews.push({
      variantId: Number(v.id),
      sku: v.sku,
      oldCostPrice: oldCost.toFixed(2),
      newCostPrice: newCost.toFixed(2),
      currentBaseBarcode: baseUnit?.barcode ?? null,
    });

    if (input.basePrices?.length && input.packPrices?.length) {
      const priceOf = (rows: ReadonlyArray<UnitTierPriceInput>, tier: PriceTier) =>
        rows.find((r) => r.priceTier === tier)?.price?.trim() || null;
      const issues = checkVariantSanity(newCost.toFixed(2), [
        {
          unitName: input.newBaseUnitName.trim() || "قطعة",
          conversionFactor: "1",
          isBaseUnit: true,
          retail: priceOf(input.basePrices, "RETAIL"),
          wholesale: priceOf(input.basePrices, "WHOLESALE"),
          government: priceOf(input.basePrices, "GOVERNMENT"),
        },
        {
          unitName: input.packUnitName.trim() || currentBaseUnitName,
          conversionFactor: String(factorNum),
          isBaseUnit: false,
          retail: priceOf(input.packPrices, "RETAIL"),
          wholesale: priceOf(input.packPrices, "WHOLESALE"),
          government: priceOf(input.packPrices, "GOVERNMENT"),
        },
      ]);
      for (const issue of issues) {
        if (!warnings.includes(issue.message)) warnings.push(issue.message);
        const safeMsg =
          issue.code === "cost_over_retail" || issue.code === "cost_over_retail_hard"
            ? "سعر البيع المحدد أقل من سعر التكلفة المحسوب — راجع المدير لضبط التسعير"
            : issue.message;
        if (!redactedWarnings.includes(safeMsg)) redactedWarnings.push(safeMsg);
      }
    }

    const vStocks = stocks.filter((s) => Number(s.variantId) === Number(v.id) && Number(s.quantity ?? 0) !== 0);
    for (const s of vStocks) {
      const oldQty = Number(s.quantity ?? 0);
      const newQty = multiplyQuantities(oldQty, factorNum);
      const oldVal = p.isConsignment ? money(0) : round2(oldCost.times(oldQty));
      const newVal = p.isConsignment ? money(0) : round2(newCost.times(newQty));
      const residual = round2(newVal.minus(oldVal));
      totalOld = totalOld.plus(oldVal);
      totalNew = totalNew.plus(newVal);
      branchRows.push({
        branchId: Number(s.branchId),
        variantId: Number(v.id),
        sku: v.sku,
        oldQuantity: oldQty,
        newQuantity: newQty,
        oldValuationIqd: oldVal.toFixed(2),
        newValuationIqd: newVal.toFixed(2),
        roundingResidualIqd: residual.toFixed(2),
      });
    }
  }

  return {
    productId: input.productId,
    productName: p.name,
    currentBaseUnitName,
    splitFactor: factorNum,
    variants: variantPreviews,
    branchRows,
    totalOldValuationIqd: totalOld.toFixed(2),
    totalNewValuationIqd: totalNew.toFixed(2),
    totalRoundingResidualIqd: round2(totalNew.minus(totalOld)).toFixed(2),
    warnings,
    redactedWarnings,
  };
}

/**
 * 3-ب) تنفيذ تفكيك وتصحيح وحدة الأساس ذرياً (1 وحدة -> وحدتان: قطعة أساس + عبوة فرعية بمعاملها وأسعارها)
 * مع ضرب الأرصدة بالمعامل، قسمة التكلفة على المعامل، وقيد فرق الفلسات تلقائياً في INVENTORY_REVALUATION.
 */
export async function splitBaseUnit(
  input: {
    productId: number;
    splitFactor: string;
    newBaseUnitName: string;
    packUnitName: string;
    packIsStoreSaleUnit?: boolean;
    transferExistingBarcodeToPack?: boolean;
    basePrices: UnitTierPriceInput[];
    packPrices: UnitTierPriceInput[];
    baseBarcodes?: Record<string, string>;
    packBarcodes?: Record<string, string>;
    reason: string;
    canSeeCost?: boolean;
  },
  actor: Actor,
): Promise<{
  splitFactor: number;
  adjustedBranchRows: number;
  totalRoundingResidualIqd: string;
}> {
  const newBaseName = input.newBaseUnitName.trim();
  const packName = input.packUnitName.trim();
  const reasonText = input.reason.trim();
  if (!newBaseName || !packName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "اسم وحدة القطعة واسم وحدة العبوة مطلوبان",
        why: "تُرك حقل وحدة الأساس الصغرى أو حقل وحدة العبوة الكبرى فارغاً",
        doThis: "أدخل اسم الوحدة الأصغر (مثل: قطعة) واسم العبوة الكبرى (مثل: كرتون أو درزن)",
      }),
    });
  }
  if (reasonText.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب تفكيك وتصحيح الوحدة مطلوب للتدقيق",
        why: "السبب المكتوب أقصر من 5 أحرف ولا يوضّح مبرّر التسوية المحاسبية",
        doThis: "اكتب سبباً واضحاً (مثال: تصحيح إدخال الدرزن كقطعة واحدة مع ضبط الرصيد والسعر)",
      }),
    });
  }
  const baseNorm = normalizeVariantDimension(newBaseName) || newBaseName;
  const packNorm = normalizeVariantDimension(packName) || packName;
  if (baseNorm === packNorm) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "اسم وحدة القطعة يطابق اسم وحدة العبوة",
        why: `أُدخل الاسم «${newBaseName}» لكلتا الوحدتين الصغرى والكبرى معاً`,
        doThis: "سمِّ الوحدة الصغرى باسم مختلف عن العبوة الكبرى (مثل: قطعة مقابل باكيت)",
      }),
    });
  }
  const factorNum = parsePackFactor(
    input.splitFactor,
    packName,
  );
  if (factorNum <= 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عدد القطع داخل العبوة يجب أن يكون 2 فأكثر",
        why: `القيمة المدخلة (${factorNum}) لا تُجري تفكيكاً بين قطعة وعبوة`,
        doThis: "أدخل عدد القطع الفعلي في العبوة (مثل 6 أو 10 أو 12 أو 24)",
      }),
    });
  }
  const normalizedBasePrices = normalizePriceRows(input.basePrices, newBaseName);
  const normalizedPackPrices = normalizePriceRows(input.packPrices, packName);

  return withTx(async (tx) => {
    await acquireCatalogBarcodeWriteLock(tx);
    const p = await loadProductForUpdateOrThrow(tx, input.productId);
    if (p.isService || p.isBundle || p.isConsignment) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن تفكيك وحدة الأساس لخدمة أو بكج أو بضاعة أمانة",
          why: "التفكيك يُعدّل أرصدة وكلف المخزون المملوك للأصناف غير المركّبة فقط ولا يُفكّك أصناف الأمانة المودَعة",
          doThis: "استعمل تبويب تصحيح اسم الوحدة أو عالج بضاعة الأمانة عبر سندات الإيداع والسحب",
        }),
      });
    }

    const variants = await tx
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.productId, input.productId), eq(productVariants.isActive, true)));
    const variantIds = variants.map((v) => Number(v.id)).sort((a, b) => a - b);
    if (!variantIds.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تعديل وحدات الصنف",
          why: "لا توجد أي متغيّرات نشطة قابلة للتفكيك تحت هذا الصنف",
          doThis: "فعّل متغيّراً أساسياً واحداً على الأقل من صفحة تعديل الصنف ثم أعد المحاولة",
        }),
      });
    }

    const allUnits = await tx
      .select()
      .from(productUnits)
      .where(inArray(productUnits.variantId, variantIds));
    await lockUnitsAndAssertNoActiveOnlineOrderChanges(
      tx,
      allUnits.map((u) => Number(u.id)),
      () => true,
    );
    await assertPeriodOpen(tx, new Date());
    const scope = await lockEconomicInventoryScope(tx, variantIds);
    await lockVariantsForUpdate(tx, variantIds);
    await assertNoActiveStocktakeForVariantsTx(tx, variantIds);
    await assertNoOpenDeactivationCommitmentsTx(tx, input.productId, variantIds);
    await assertNoOpenPurchaseOrdersForVariantsTx(tx, variantIds);
    const [activeOutputRecipe] = await tx
      .select({ id: productionRecipes.id, name: productionRecipes.name })
      .from(productionRecipes)
      .where(
        and(
          inArray(productionRecipes.outputVariantId, variantIds),
          eq(productionRecipes.isActive, true),
        ),
      )
      .limit(1);
    if (activeOutputRecipe) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن تفكيك وحدة الأساس لصنف مرتبط كمنتج مخرج في وصفة إنتاج نشطة",
          why: `الصنف مستخدم كمخرج إنتاج في الوصفة النشطة «${activeOutputRecipe.name || `#${activeOutputRecipe.id}`}»`,
          doThis: "عطّل وصفة الإنتاج المرتبطة مؤقتاً ثم أعد تفعيلها وتحديث وحدة المخرج بعد إتمام التفكيك",
        }),
      });
    }

    // منع التفكيك أثناء وجود تحويل مخزني بالطريق (IN_TRANSIT)
    for (const v of variants) {
      const transitMap = v.transitBaseBySourceBranch ?? null;
      if (transitMap && Object.values(transitMap).some((q) => Number(q ?? 0) !== 0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تفكيك وحدة الأساس أثناء وجود تحويل مخزني بالطريق",
            why: `المتغيّر (${v.sku}) عليه كمية محوّلة بين الفروع لم تُستلم بعد`,
            doThis: "استلم التحويل المخزني المعلّق أو ألغِه أولاً ثم أعد تنفيذ تفكيك الوحدة",
          }),
        });
      }
    }

    await snapshotProductBeforeUpdate(
      tx,
      input.productId,
      `تفكيك وحدة الأساس (×${factorNum} إلى «${newBaseName}» + «${packName}»): ${reasonText}`,
      actor,
    );

    try {
      await tx.execute(sql`SET @app_user_id = ${actor.userId}`);
    } catch (err) {
      rethrowIfTransactionFatal(err);
      if (process.env.NODE_ENV !== "test") throw err;
    }

    let adjustedBranchRows = 0;
    let totalResidual = money(0);
    const docRef = `USPLIT-${input.productId}-${Date.now()}`;

    for (const v of variants) {
      const variantId = Number(v.id);
      const variantKey = String(variantId);
      const vUnits = allUnits.filter((u) => Number(u.variantId) === variantId && u.isActive !== false);
      const baseUnit = vUnits.find((u) => u.isBaseUnit);
      if (!baseUnit) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر تفكيك المتغيّر (${v.sku})`,
            why: "هذا المتغيّر لا يحتوي على وحدة أساس نشطة حالياً",
            doThis: "احفظ وحدة أساس نشطة للمتغيّر من شاشة تعديل الصنف أولاً ثم أعد المحاولة",
          }),
        });
      }

      // فحص عدم تصادم اسم العبوة مع عبوات ثالثة قائمة بتحويل مختلف
      const conflictingSub = vUnits.find(
        (u) =>
          !u.isBaseUnit &&
          ((normalizeVariantDimension(u.unitName) || u.unitName.trim()) === packNorm ||
            (normalizeVariantDimension(u.unitName) || u.unitName.trim()) === baseNorm),
      );
      if (conflictingSub) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `توجد عبوة فرعية نشطة مسبقاً باسم «${conflictingSub.unitName}»`,
            why: "الاسم المختار مستخدم بالفعل لعبوة فرعية أخرى على نفس المتغيّر",
            doThis: "اختر اسماً مختلفاً للعبوة أو عدّل العبوة القائمة من تبويب «تعديل عبوة فرعية»",
          }),
        });
      }

      const oldCost = money(v.costPrice ?? 0);
      const newCost = round2(oldCost.div(factorNum));

      const priceOf = (rows: ReadonlyArray<{ priceTier: PriceTier; price: string }>, tier: PriceTier) =>
        rows.find((r) => r.priceTier === tier)?.price ?? null;
      assertVariantSanityOrThrow(
        v.color || v.sku,
        newCost.toFixed(2),
        [
          {
            unitName: newBaseName,
            conversionFactor: "1",
            isBaseUnit: true,
            retail: priceOf(normalizedBasePrices, "RETAIL"),
            wholesale: priceOf(normalizedBasePrices, "WHOLESALE"),
            government: priceOf(normalizedBasePrices, "GOVERNMENT"),
          },
          {
            unitName: packName,
            conversionFactor: String(factorNum),
            isBaseUnit: false,
            retail: priceOf(normalizedPackPrices, "RETAIL"),
            wholesale: priceOf(normalizedPackPrices, "WHOLESALE"),
            government: priceOf(normalizedPackPrices, "GOVERNMENT"),
          },
        ],
        { redactCost: input.canSeeCost === false },
      );

      // إدارة الباركودات (نقل باركود الكرتون القديم للعبوة اختيارياً ومنع التصادم)
      const moveOldBarcodeToPack = input.transferExistingBarcodeToPack === true;
      const oldBaseBarcode = baseUnit.barcode ?? "";
      const rawBaseBarcode =
        input.baseBarcodes && variantKey in input.baseBarcodes
          ? input.baseBarcodes[variantKey] ?? ""
          : moveOldBarcodeToPack
            ? ""
            : oldBaseBarcode;
      const rawPackBarcode =
        input.packBarcodes && variantKey in input.packBarcodes
          ? input.packBarcodes[variantKey] ?? ""
          : moveOldBarcodeToPack
            ? oldBaseBarcode
            : "";

      const baseBcCheck = canonicalizeBarcodeInput(rawBaseBarcode);
      const packBcCheck = canonicalizeBarcodeInput(rawPackBarcode);
      if (baseBcCheck && packBcCheck && baseBcCheck === packBcCheck) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `الباركود (${baseBcCheck}) مكرّر للقطعة وللعبوة معاً`,
            why: "لا يمكن أن تحمل القطعة المفردة والعبوة الكبرى نفس الباركود عند المسح في الكاشير",
            doThis: "خصّص باركود العبوة للكارتون/الباكيت واترك للقطعة باركودها الخاص أو ولّد لها ملصقاً جديداً",
          }),
        });
      }
      const codesToCheck = [baseBcCheck, packBcCheck].filter(Boolean);
      if (codesToCheck.length) {
        const clashes = await findBarcodeClashes(tx, codesToCheck, {
          ignorePrimaryUnitIds: [Number(baseUnit.id)],
          forShare: true,
        });
        if (clashes[0]) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: `الباركود (${clashes[0].code}) محجوز لمادة أخرى`,
              why: `هذا الباركود مُسجَّل حالياً على «${clashes[0].takenBy}»`,
              doThis: "امسح باركوداً مختلفاً خاصاً بهذه العبوة أو حرّر الباركود من المادة الأخرى أولاً",
            }),
          });
        }
      }

      // قراءة الأرصدة المملوكة وضبط مخزون الفروع والتكلفة
      const owned = await readEconomicOwnedPositions(tx, scope, variantId);
      const branchStocks = await tx
        .select()
        .from(branchStock)
        .where(eq(branchStock.variantId, variantId))
        .for("update");

      const nonZeroStocks = branchStocks.filter((s) => Number(s.quantity ?? 0) !== 0);
      if (!canCrossBranches(actor)) {
        const foreignStock = nonZeroStocks.some((s) => Number(s.branchId) !== Number(actor.branchId));
        if (foreignStock) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر تفكيك وحدة الأساس لصنف له رصيد في فرع آخر",
              why: "وحدة الأساس والتكلفة مشتركة بين جميع الفروع، ويوجد رصيد فعلي في فرع خارج نطاقك",
              doThis: "اطلب من المالك أو الإدارة العامة تنفيذ التفكيك ليشمل جميع الفروع ذرياً",
            }),
          });
        }
      }

      const hasNegativeStock = nonZeroStocks.some((s) => Number(s.quantity ?? 0) < 0);
      if (hasNegativeStock) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر تفكيك وحدة الأساس للمتغيّر (${v.sku}) لوجود رصيد مخزني سالب`,
            why: "لا يمكن ضرب أو ترحيل رصيد سالب أثناء تفكيك وحدة الأساس",
            doThis: "نفّذ تسوية مخزنية أو أدخل استلام المشتريات لتصحيح الرصيد السالب أولاً ثم أعد التفكيك",
          }),
        });
      }

      const requiresHistoricalRollover = await hasHistoricalReversibleDocumentsTx(
        tx,
        variantId,
        vUnits.map((u) => Number(u.id)),
      );

      // تسوية فرق التقريب الفلسي إن وُجد على المخزون المملوك
      if (!p.isConsignment) {
        for (const pos of owned.positions) {
          const oldOwnedQty = Number(pos.ownedQuantity ?? 0);
          if (oldOwnedQty === 0) continue;
          const newOwnedQty = multiplyQuantities(oldOwnedQty, factorNum);
          const oldVal = round2(oldCost.times(oldOwnedQty));
          const newVal = round2(newCost.times(newOwnedQty));
          const residual = round2(newVal.minus(oldVal));
          if (residual.isZero()) continue;
          totalResidual = round2(totalResidual.plus(residual));
          const gain = residual.isPositive();
          const absDelta = residual.abs();
          const postingSourceComponents = gain
            ? { roleDebits: { INVENTORY: absDelta }, roleCredits: { INVENTORY_REVALUATION: absDelta } }
            : { roleDebits: { INVENTORY_REVALUATION: absDelta }, roleCredits: { INVENTORY: absDelta } };

          await postEntry(tx, {
            entryType: "ADJUST",
            branchId: Number(pos.branchId),
            cost: residual.neg(),
            profit: residual,
            amount: money(0),
            dedupeKey: `UNIT_SPLIT:${docRef}:${variantId}:${pos.branchId}`,
            notes: `تسوية تقريب تفكيك وحدة الأساس للصنف #${input.productId} (${v.sku})`,
            createdBy: actor.userId,
            postingIntent: gain
              ? createPostingIntent(
                  "ADJUST_INVENTORY_REVALUATION_GAIN",
                  "ADJUST",
                  [debitLine("INVENTORY", absDelta), creditLine("INVENTORY_REVALUATION", absDelta)],
                  postingSourceComponents,
                )
              : createPostingIntent(
                  "ADJUST_INVENTORY_REVALUATION_LOSS",
                  "ADJUST",
                  [debitLine("INVENTORY_REVALUATION", absDelta), creditLine("INVENTORY", absDelta)],
                  postingSourceComponents,
                ),
            postingSourceComponents,
          });
        }
      }

      if (requiresHistoricalRollover) {
        // المتغيّر مرتبط بفواتير أو استلامات تاريخية: نُقاعد المتغيّر القديم بواحدته التاريخية حتى تبقى أي مرتجعات سابقة سليمة ١٠٠٪، وننشئ متغيّراً نشطاً بديلاً بنفس SKU على نفس الصنف.
        for (const s of nonZeroStocks) {
          const oldQty = Number(s.quantity ?? 0);
          await tx
            .update(branchStock)
            .set({ quantity: toDbQuantity(0) as unknown as number })
            .where(eq(branchStock.id, Number(s.id)));
          const absOldStr = toDbQuantity(Math.abs(oldQty));
          await tx.insert(inventoryMovements).values({
            variantId,
            branchId: Number(s.branchId),
            movementType: "ADJUST",
            quantity: Math.abs(oldQty),
            signedDelta: -oldQty,
            referenceType: "UNIT_SPLIT",
            referenceId: input.productId,
            documentNumber: docRef,
            notes: `إقفال رصيد العبوات القديمة «${baseUnit.unitName}» للتفكيك ×${factorNum} — ${reasonText} (فرق -${absOldStr})`,
            createdBy: actor.userId,
          });
        }

        const otherSubUnits = vUnits.filter((u) => !u.isBaseUnit);
        const otherSubUnitIds = otherSubUnits.map((u) => Number(u.id));
        const otherSubPrices = otherSubUnitIds.length
          ? await tx
              .select()
              .from(productPrices)
              .where(inArray(productPrices.productUnitId, otherSubUnitIds))
          : [];

        // إخلاء باركودات الوحدات القديمة وتقاعد المتغيّر القديم لتحرير SKU والباركود
        await tx
          .update(productUnits)
          .set({ barcode: null, isActive: false, isStoreSaleUnit: false })
          .where(eq(productUnits.variantId, variantId));
        await tx
          .update(productVariants)
          .set({
            sku: makeRetiredSplitSku(v.sku, variantId),
            isActive: false,
          })
          .where(eq(productVariants.id, variantId));

        const newVarIns = await tx.insert(productVariants).values({
          productId: input.productId,
          sku: v.sku,
          variantName: v.variantName,
          variantKind: v.variantKind,
          color: v.color,
          colorHex: v.colorHex,
          size: v.size,
          costPrice: toDbMoney(newCost),
          minStock: Math.round(Number(v.minStock ?? 0) * factorNum),
          reorderPoint: Math.round(Number(v.reorderPoint ?? 0) * factorNum),
          seasonTarget: Math.round(Number(v.seasonTarget ?? 0) * factorNum),
          isActive: true,
        });
        const newVariantId = extractInsertId(newVarIns);

        await tx
          .update(productImages)
          .set({ variantId: newVariantId })
          .where(eq(productImages.variantId, variantId));

        const oldThresholds = await tx
          .select()
          .from(variantBranchThresholds)
          .where(eq(variantBranchThresholds.variantId, variantId));
        for (const th of oldThresholds) {
          await tx
            .update(variantBranchThresholds)
            .set({
              variantId: newVariantId,
              minStock: th.minStock != null ? Math.round(Number(th.minStock) * factorNum) : null,
              reorderPoint:
                th.reorderPoint != null ? Math.round(Number(th.reorderPoint) * factorNum) : null,
            })
            .where(eq(variantBranchThresholds.id, Number(th.id)));
        }

        const newBaseIns = await tx.insert(productUnits).values({
          variantId: newVariantId,
          unitName: newBaseName,
          conversionFactor: "1",
          barcode: canonicalizeBarcodeForStorage(rawBaseBarcode),
          isBaseUnit: true,
          isStoreSaleUnit: Boolean(baseUnit.isStoreSaleUnit),
          isActive: true,
        });
        const newBaseUnitId = extractInsertId(newBaseIns);
        await replaceUnitPricesTx(tx, newBaseUnitId, normalizedBasePrices, actor);

        const packIns = await tx.insert(productUnits).values({
          variantId: newVariantId,
          unitName: packName,
          conversionFactor: String(factorNum),
          barcode: canonicalizeBarcodeForStorage(rawPackBarcode),
          isBaseUnit: false,
          isStoreSaleUnit: input.packIsStoreSaleUnit ?? false,
          isActive: true,
        });
        const packUnitId = extractInsertId(packIns);
        await replaceUnitPricesTx(tx, packUnitId, normalizedPackPrices, actor);

        // ترحيل الباركودات المرادفة وأسعار العقود التفاوضية من وحدة العبوة القديمة إلى وحدة العبوة الجديدة
        await tx
          .update(productUnitBarcodes)
          .set({ productUnitId: moveOldBarcodeToPack ? packUnitId : newBaseUnitId })
          .where(eq(productUnitBarcodes.productUnitId, Number(baseUnit.id)));
        await tx
          .update(customerContractPrices)
          .set({ productUnitId: packUnitId })
          .where(
            and(
              eq(customerContractPrices.productUnitId, Number(baseUnit.id)),
              eq(customerContractPrices.isActive, true),
            ),
          );

        for (const sub of otherSubUnits) {
          const nextSubFactor = new Decimal(sub.conversionFactor).times(factorNum).toFixed(0);
          const subIns = await tx.insert(productUnits).values({
            variantId: newVariantId,
            unitName: sub.unitName,
            conversionFactor: nextSubFactor,
            barcode: sub.barcode,
            isBaseUnit: false,
            isStoreSaleUnit: Boolean(sub.isStoreSaleUnit),
            isActive: true,
          });
          const newSubId = extractInsertId(subIns);
          const sPrices = otherSubPrices
            .filter((pr) => Number(pr.productUnitId) === Number(sub.id))
            .map((pr) => ({ priceTier: pr.priceTier as PriceTier, price: String(pr.price) }));
          if (sPrices.length) {
            await replaceUnitPricesTx(tx, newSubId, sPrices, actor);
          }
          await tx
            .update(productUnitBarcodes)
            .set({ productUnitId: newSubId })
            .where(eq(productUnitBarcodes.productUnitId, Number(sub.id)));
          await tx
            .update(customerContractPrices)
            .set({ productUnitId: newSubId })
            .where(
              and(
                eq(customerContractPrices.productUnitId, Number(sub.id)),
                eq(customerContractPrices.isActive, true),
              ),
            );
        }

        const rolloverStocks = branchStocks.filter(
          (s) => Number(s.quantity ?? 0) !== 0 || s.openedAt != null,
        );
        for (const s of rolloverStocks) {
          const oldQty = Number(s.quantity ?? 0);
          const newQty = multiplyQuantities(oldQty, factorNum);
          await tx.insert(branchStock).values({
            branchId: Number(s.branchId),
            variantId: newVariantId,
            quantity: toDbQuantity(newQty) as unknown as number,
            ...(s.openedAt != null ? { openedAt: s.openedAt } : {}),
          });
          if (newQty !== 0) {
            const absNewStr = toDbQuantity(Math.abs(newQty));
            await tx.insert(inventoryMovements).values({
              variantId: newVariantId,
              branchId: Number(s.branchId),
              movementType: "ADJUST",
              quantity: Math.abs(newQty),
              signedDelta: newQty,
              referenceType: "UNIT_SPLIT",
              referenceId: input.productId,
              documentNumber: docRef,
              notes: `تثبيت رصيد القطع بعد تفكيك «${baseUnit.unitName}» ×${factorNum} إلى «${newBaseName}» — ${reasonText} (فرق +${absNewStr})`,
              createdBy: actor.userId,
            });
            adjustedBranchRows++;
          }
        }
      } else {
        for (const s of nonZeroStocks) {
          const oldQty = Number(s.quantity ?? 0);
          const newQty = multiplyQuantities(oldQty, factorNum);
          const deltaQty = subtractQuantities(newQty, oldQty);
          await tx
            .update(branchStock)
            .set({ quantity: toDbQuantity(newQty) as unknown as number })
            .where(eq(branchStock.id, Number(s.id)));

          const signPrefix = deltaQty >= 0 ? "+" : "-";
          const absDeltaStr = toDbQuantity(Math.abs(deltaQty));
          await tx.insert(inventoryMovements).values({
            variantId,
            branchId: Number(s.branchId),
            movementType: "ADJUST",
            quantity: Math.abs(deltaQty),
            signedDelta: deltaQty,
            referenceType: "UNIT_SPLIT",
            referenceId: input.productId,
            documentNumber: docRef,
            notes: `تفكيك وحدة الأساس «${baseUnit.unitName}» ×${factorNum} إلى «${newBaseName}» — ${reasonText} (فرق ${signPrefix}${absDeltaStr})`,
            createdBy: actor.userId,
          });
          adjustedBranchRows++;
        }

        // ضرب العبوات الفرعية الأخرى القائمة (إن وُجدت) بنفس معامل التفكيك للحفاظ على سعتها الحقيقية
        for (const sub of vUnits.filter((u) => !u.isBaseUnit)) {
          const nextSubFactor = new Decimal(sub.conversionFactor).times(factorNum).toFixed(0);
          await tx
            .update(productUnits)
            .set({ conversionFactor: nextSubFactor })
            .where(eq(productUnits.id, Number(sub.id)));
        }

        // تحديث التكلفة وحدود إعادة الطلب للمتغيّر
        await tx
          .update(productVariants)
          .set({
            costPrice: toDbMoney(newCost),
            minStock: Math.round(Number(v.minStock ?? 0) * factorNum),
            reorderPoint: Math.round(Number(v.reorderPoint ?? 0) * factorNum),
            seasonTarget: Math.round(Number(v.seasonTarget ?? 0) * factorNum),
          })
          .where(eq(productVariants.id, variantId));
        await syncLatestPriceAnomalyLogTx(tx, variantId, actor.userId, reasonText);

        const inPlaceThresholds = await tx
          .select()
          .from(variantBranchThresholds)
          .where(eq(variantBranchThresholds.variantId, variantId));
        for (const th of inPlaceThresholds) {
          await tx
            .update(variantBranchThresholds)
            .set({
              minStock: th.minStock != null ? Math.round(Number(th.minStock) * factorNum) : null,
              reorderPoint:
                th.reorderPoint != null ? Math.round(Number(th.reorderPoint) * factorNum) : null,
            })
            .where(eq(variantBranchThresholds.id, Number(th.id)));
        }

        // إخلاء الباركود القديم مؤقتاً إذا كان سيُنقَل للعبوة الجديدة لتفادي قيد UNIQUE
        if (moveOldBarcodeToPack && baseUnit.barcode) {
          await tx
            .update(productUnits)
            .set({ barcode: null })
            .where(eq(productUnits.id, Number(baseUnit.id)));
        }

        // تحديث وحدة الأساس في مكانها إلى «قطعة» (factor=1) وأسعارها الجديدة
        await tx
          .update(productUnits)
          .set({
            unitName: newBaseName,
            conversionFactor: "1",
            barcode: canonicalizeBarcodeForStorage(rawBaseBarcode),
            isBaseUnit: true,
          })
          .where(eq(productUnits.id, Number(baseUnit.id)));
        await replaceUnitPricesTx(tx, Number(baseUnit.id), normalizedBasePrices, actor);

        // إنشاء وحدة العبوة الكبرى الثانية (factor=splitFactor) وأسعارها وباركودها
        const packIns = await tx.insert(productUnits).values({
          variantId,
          unitName: packName,
          conversionFactor: String(factorNum),
          barcode: canonicalizeBarcodeForStorage(rawPackBarcode),
          isBaseUnit: false,
          isStoreSaleUnit: input.packIsStoreSaleUnit ?? false,
          isActive: true,
        });
        const packUnitId = extractInsertId(packIns);
        await replaceUnitPricesTx(tx, packUnitId, normalizedPackPrices, actor);

        if (moveOldBarcodeToPack) {
          await tx
            .update(productUnitBarcodes)
            .set({ productUnitId: packUnitId })
            .where(eq(productUnitBarcodes.productUnitId, Number(baseUnit.id)));
        }
        // ترحيل أسعار العقود الخاصة التي كانت مرتبطة بالعبوة القديمة إلى وحدة العبوة الجديدة كي لا يُحاسَب الزبون بسعر العبوة على القطعة الواحدة
        await tx
          .update(customerContractPrices)
          .set({ productUnitId: packUnitId })
          .where(
            and(
              eq(customerContractPrices.productUnitId, Number(baseUnit.id)),
              eq(customerContractPrices.isActive, true),
            ),
          );
      }
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId ?? null },
      {
        action: "product.unit.splitBase",
        entityType: "product",
        entityId: String(input.productId),
        oldValue: null,
        newValue: {
          splitFactor: factorNum,
          newBaseUnitName: newBaseName,
          packUnitName: packName,
          adjustedBranchRows,
          totalRoundingResidualIqd: totalResidual.toFixed(2),
          reason: reasonText,
        },
      },
    );

    return {
      splitFactor: factorNum,
      adjustedBranchRows,
      totalRoundingResidualIqd: totalResidual.toFixed(2),
    };
  });
}

/** 4) جلب معرفات وحدات الأصناف النشطة التي تغيّرت أسعارها خلال يوم العمل الحالي بتوقيت بغداد (لطباعة ملصقات الرف بنقرة واحدة). */
export async function listTodayPriceChangedUnitIds(
  opts: number | { limit?: number; offset?: number } = 200,
): Promise<{
  unitIds: number[];
  count: number;
  hasMore: boolean;
}> {
  const limit = typeof opts === "number" ? opts : (opts.limit ?? 200);
  const offset = typeof opts === "number" ? 0 : Math.max(opts.offset ?? 0, 0);
  const clampedLimit = Math.min(Math.max(limit, 1), 500);
  const db = requireDb();
  const { start, endExclusive } = baghdadTodayUtcRange();
  const rows = await db
    .select({
      productUnitId: priceChangeLog.productUnitId,
      latestAt: sql<Date>`MAX(${priceChangeLog.createdAt})`,
    })
    .from(priceChangeLog)
    .innerJoin(productUnits, eq(priceChangeLog.productUnitId, productUnits.id))
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        gte(priceChangeLog.createdAt, start),
        lt(priceChangeLog.createdAt, endExclusive),
        eq(productUnits.isActive, true),
        eq(productVariants.isActive, true),
        eq(products.isActive, true),
      ),
    )
    .groupBy(priceChangeLog.productUnitId)
    .orderBy(desc(sql`MAX(${priceChangeLog.createdAt})`), desc(priceChangeLog.productUnitId))
    .offset(offset)
    .limit(clampedLimit + 1);

  const hasMore = rows.length > clampedLimit;
  const sliced = hasMore ? rows.slice(0, clampedLimit) : rows;
  const unitIds = sliced
    .map((r) => Number(r.productUnitId))
    .filter((id) => Number.isFinite(id) && id > 0);
  return { unitIds, count: unitIds.length, hasMore };
}
