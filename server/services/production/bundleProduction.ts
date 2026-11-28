import { lockProductionInventoryScope, syncProductionBundleCosts } from "./bundleCostScope";
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  branchStock,
  bundleComponents,
  productUnits,
  productVariants,
  productionRecipeLines,
  productionRecipes,
  products,
} from "../../../drizzle/schema";
import { requiredBatchMultiple } from "../../../shared/batchDivisibility";
import { subtractQuantities } from "@shared/quantity";
import {
  collectBundleProductionLockVariantIds,
  deriveBundleComponentSubRequestId,
  isValidBatchYield,
  sortLockIds,
  type AggregatedMaterialDto,
  type AnalyzeBundleRequirementsInput,
  type BundleRequirementsAnalysisResult,
  type ComponentRequirementDto,
  type ProduceBundleComponentsInput,
  type ProduceBundleComponentsResult,
} from "../../../shared/bundleProductionTypes";
import type { MaterialSubstitutionItem } from "../../../shared/recipeSubstitutionTypes";
import { loadVariantAvailability } from "../catalog/variantAvailability";
import { ensureBranchStockRows } from "../inventoryService";
import { money, round2, toDateStr } from "../money";
import type { Actor } from "../tx";
import { withTx } from "../tx";
import { createProductionInTx } from "./create";

/**
 * تحليل احتياجات إنتاج مكونات البكج:
 * - قراءة مكوّنات البكج والوصفات النشطة لكل مكوّن.
 * - فحص رصيد الفرع واحتساب العجز الصافي.
 * - جبر الدفعة لمضاعف القسمة الشرعي (batch divisibility).
 * - تجميع المواد الخام المشتركة واحتساب عنق الزجاجة الحاكم (bottleneck).
 */
export async function analyzeBundleRequirements(
  input: AnalyzeBundleRequirementsInput & { branchId: number }
): Promise<BundleRequirementsAnalysisResult> {
  return withTx(async (tx) => {
    // ① فحص وجود البكج وأهليته
    const [bundleRow] = await tx
      .select({
        variantId: productVariants.id,
        productId: products.id,
        productName: products.name,
        sku: productVariants.sku,
        isBundle: products.isBundle,
        isActive: products.isActive,
        variantActive: productVariants.isActive,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.id, input.bundleVariantId))
      .limit(1);

    if (!bundleRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "البكج المطلوب غير موجود",
          why: `لم يتم العثور على الصنف برقم التعريف ${input.bundleVariantId}`,
          doThis: "تحقق من اختيار الصنف أو حدّث الصفحة",
        }),
      });
    }

    if (!bundleRow.isBundle) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "المنتج المحدد ليس بكجاً مركّباً",
          why: "هذه العملية مخصصة حصراً للأصناف المركبة (البكجات)",
          doThis: "اختر منتجاً مُعرّفاً كـ بكج، أو افتح صفحة إنتاج الوصفات العادية",
        }),
      });
    }

    if (!bundleRow.isActive || !bundleRow.variantActive) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "البكج المطلوب معطّل",
          why: "منتج البكج أو متغيّره ليس نشطاً في النظام",
          doThis: "فعّل البكج أولاً في بطاقة المنتج قبل طلب تحليله أو إنتاجه",
        }),
      });
    }

    // ② قراءة مكونات البكج
    const compRows = await tx
      .select({
        id: bundleComponents.id,
        componentVariantId: bundleComponents.componentVariantId,
        componentBaseQuantity: bundleComponents.componentBaseQuantity,
        productId: products.id,
        productName: products.name,
        sku: productVariants.sku,
        costPrice: productVariants.costPrice,
        isBundle: products.isBundle,
        isService: products.isService,
        productActive: products.isActive,
        variantActive: productVariants.isActive,
      })
      .from(bundleComponents)
      .innerJoin(productVariants, eq(bundleComponents.componentVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(bundleComponents.bundleVariantId, input.bundleVariantId))
      .orderBy(asc(bundleComponents.sortOrder), asc(bundleComponents.id));

    if (!compRows.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "البكج لا يحتوي على أي مكونات معرّفة",
          why: "لا يمكن تحليل احتياجات أو إنتاج بكج بدون مكوّنات في وصفته",
          doThis: "قم بتعريف مكوّنات البكج أولاً في بطاقة المنتج",
        }),
      });
    }

    for (const c of compRows) {
      if (!c.productActive || !c.variantActive) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "مكوّن معطّل في البكج",
            why: `المكوّن «${c.productName}» أو متغيّره معطّل في النظام`,
            doThis: "فعّل المكوّن أولاً في بطاقة المنتج أو أزله من تركيبة البكج",
          }),
        });
      }
    }

    const compVariantIds = compRows.map((c) => c.componentVariantId);

    // استعلام الوحدات الأساسية النشطة للمكونات لعرضها واستخدامها في بناء/نسخ الوصفات
    const baseUnits = compVariantIds.length > 0
      ? await tx
          .select({
            id: productUnits.id,
            variantId: productUnits.variantId,
            unitName: productUnits.unitName,
            isBaseUnit: productUnits.isBaseUnit,
            isActive: productUnits.isActive,
          })
          .from(productUnits)
          .where(
            and(
              inArray(productUnits.variantId, compVariantIds),
              eq(productUnits.isBaseUnit, true),
              eq(productUnits.isActive, true),
            ),
          )
      : [];
    const baseUnitByVariant = new Map<number, { id: number; unitName: string }>();
    for (const u of baseUnits) {
      const vid = Number(u.variantId);
      if (!baseUnitByVariant.has(vid)) {
        baseUnitByVariant.set(vid, { id: Number(u.id), unitName: u.unitName });
      }
    }

    // ③ استعلام الوصفات النشطة للمكونات
    const activeRecipes = await tx
      .select({
        id: productionRecipes.id,
        name: productionRecipes.name,
        outputVariantId: productionRecipes.outputVariantId,
        laborPerOutputBase: productionRecipes.laborPerOutputBase,
        wasteStdPct: productionRecipes.wasteStdPct,
        isActive: productionRecipes.isActive,
      })
      .from(productionRecipes)
      .where(
        and(
          inArray(productionRecipes.outputVariantId, compVariantIds),
          eq(productionRecipes.isActive, true),
        )
      )
      .orderBy(asc(productionRecipes.id));

    const recipeByVariantId = new Map<number, (typeof activeRecipes)[number]>();
    for (const r of activeRecipes) {
      if (!recipeByVariantId.has(Number(r.outputVariantId))) {
        recipeByVariantId.set(Number(r.outputVariantId), r);
      }
    }

    const recipeIds = activeRecipes.map((r) => r.id);
    let recipeLines: Array<{
      recipeId: number;
      inputVariantId: number;
      qtyPerOutputBase: string;
      materialName: string | null;
      sku: string | null;
      unitName: string | null;
      materialCostPrice: string;
    }> = [];

    if (recipeIds.length > 0) {
      recipeLines = await tx
        .select({
          recipeId: productionRecipeLines.recipeId,
          inputVariantId: productionRecipeLines.inputVariantId,
          qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
          materialName: products.name,
          sku: productVariants.sku,
          unitName: productUnits.unitName,
          materialCostPrice: productVariants.costPrice,
        })
        .from(productionRecipeLines)
        .innerJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .leftJoin(productUnits, eq(productionRecipeLines.inputProductUnitId, productUnits.id))
        .where(inArray(productionRecipeLines.recipeId, recipeIds))
        .orderBy(asc(productionRecipeLines.recipeId), asc(productionRecipeLines.id));
    }

    const substitutions = input.materialSubstitutions ?? [];

    const subDetailsMap = new Map<
      number,
      { name: string; sku: string; unitName: string; costPrice: string }
    >();
    const unitNameById = new Map<number, string>();

    if (substitutions.length > 0) {
      const subVarIds = Array.from(new Set(substitutions.map((s) => Number(s.substituteVariantId))));
      const subUnitIds = substitutions
        .map((s) => s.substituteProductUnitId)
        .filter((id): id is number => id != null);

      const [subVarRows, subUnitRows] = await Promise.all([
        tx
          .select({
            variantId: productVariants.id,
            productName: products.name,
            sku: productVariants.sku,
            costPrice: productVariants.costPrice,
            baseUnitName: productUnits.unitName,
          })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .leftJoin(
            productUnits,
            and(
              eq(productUnits.variantId, productVariants.id),
              eq(productUnits.isBaseUnit, true)
            )
          )
          .where(inArray(productVariants.id, subVarIds)),
        subUnitIds.length > 0
          ? tx
              .select({
                id: productUnits.id,
                unitName: productUnits.unitName,
              })
              .from(productUnits)
              .where(inArray(productUnits.id, subUnitIds))
          : Promise.resolve([]),
      ]);

      for (const u of subUnitRows) {
        unitNameById.set(Number(u.id), u.unitName);
      }

      for (const row of subVarRows) {
        subDetailsMap.set(Number(row.variantId), {
          name: row.productName,
          sku: row.sku,
          unitName: row.baseUnitName ?? "وحدة",
          costPrice: row.costPrice ?? "0",
        });
      }
    }

    const effectiveRecipeLines = recipeLines.map((l) => {
      const origId = Number(l.inputVariantId);
      const sub =
        substitutions.find(
          (s) =>
            Number(s.originalVariantId) === origId &&
            s.recipeId != null &&
            Number(s.recipeId) === Number(l.recipeId)
        ) ??
        substitutions.find(
          (s) => Number(s.originalVariantId) === origId && s.recipeId == null
        );
      if (!sub) {
        return {
          ...l,
          isSubstituted: false,
          originalVariantId: null as number | null,
          originalMaterialName: null as string | null,
          originalSku: null as string | null,
        };
      }
      const subDetails = subDetailsMap.get(Number(sub.substituteVariantId));
      const effectiveUnitName =
        (sub.substituteProductUnitId != null
          ? unitNameById.get(Number(sub.substituteProductUnitId))
          : null) ??
        subDetails?.unitName ??
        l.unitName ??
        "وحدة";

      return {
        recipeId: l.recipeId,
        inputVariantId: Number(sub.substituteVariantId),
        qtyPerOutputBase:
          sub.qtyPerOutputBase != null && String(sub.qtyPerOutputBase).trim() !== ""
            ? String(sub.qtyPerOutputBase)
            : String(l.qtyPerOutputBase),
        materialName: subDetails?.name ?? `بديل #${sub.substituteVariantId}`,
        sku: subDetails?.sku ?? "",
        unitName: effectiveUnitName,
        materialCostPrice: subDetails?.costPrice ?? "0",
        isSubstituted: true,
        originalVariantId: origId,
        originalMaterialName: l.materialName,
        originalSku: l.sku,
      };
    });

    const linesByRecipeId = new Map<number, typeof effectiveRecipeLines>();
    for (const l of effectiveRecipeLines) {
      const rid = Number(l.recipeId);
      const arr = linesByRecipeId.get(rid) ?? [];
      arr.push(l);
      linesByRecipeId.set(rid, arr);
    }

    // التحقق من أن كل وصفة مكوّن نشطة تحتوي على بنود مدخلات
    for (const r of activeRecipes) {
      const lines = linesByRecipeId.get(r.id) ?? [];
      if (lines.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "وصفة مكوّن بلا مدخلات",
            why: `الوصفة «${r.name}» لا تحتوي على أي بنود مواد خام`,
            doThis: "أضف مكوّنات للوصفة أولاً في شاشة وصفات الإنتاج أو عطّلها",
          }),
        });
      }
    }

    // ④ استعلام الأرصدة المتاحة للفرع (للمكونات والمواد الخام الأصلية والبديلة)
    const allVariantIdsToProbe = Array.from(
      new Set([
        ...compVariantIds,
        ...recipeLines.map((l) => Number(l.inputVariantId)),
        ...effectiveRecipeLines.map((l) => Number(l.inputVariantId)),
      ])
    ).sort((a, b) => a - b);

    const availabilityMap = await loadVariantAvailability(
      tx,
      input.branchId,
      allVariantIdsToProbe
    );

    // ⑤ بناء مصفوفة المكونات واحتساب العجز وجبر المضاعف (مع مراعاة التالف المتوقع scrapQty)
    const userBatchMap = input.batches
      ? new Map(input.batches.map((b) => [Number(b.variantId), b]))
      : null;

    const components: ComponentRequirementDto[] = [];
    for (const c of compRows) {
      const variantId = c.componentVariantId;
      const avail = availabilityMap.get(variantId);
      const onHandStock = Math.max(0, avail?.availableBase ?? 0);
      const totalRequiredQty = input.bundleQuantity * c.componentBaseQuantity;

      let shortageQty: number;
      if (input.mode === "FULL_QUANTITY") {
        shortageQty = totalRequiredQty;
      } else {
        shortageQty = Math.max(0, subtractQuantities(totalRequiredQty, onHandStock));
      }

      const recipe = recipeByVariantId.get(variantId);
      const isManufactured = Boolean(recipe);
      const recLines = recipe ? (linesByRecipeId.get(recipe.id) ?? []) : [];
      const coefficients = recLines.map((l) => String(l.qtyPerOutputBase));
      const requiredMultiple = isManufactured ? requiredBatchMultiple(coefficients) : 1;
      const expectedScrapQty = Math.max(0, Number(userBatchMap?.get(variantId)?.scrapQty ?? 0));

      let suggestedBatchQty = 0;
      let surplusBufferQty = 0;

      if (isManufactured && shortageQty > 0) {
        const neededBatchBeforeMultiple = shortageQty + expectedScrapQty;
        suggestedBatchQty =
          requiredMultiple > 1
            ? Math.ceil(neededBatchBeforeMultiple / requiredMultiple) * requiredMultiple
            : Math.ceil(neededBatchBeforeMultiple);
        surplusBufferQty = Math.max(0, subtractQuantities(suggestedBatchQty - expectedScrapQty, shortageQty));
      }

      const laborPerUnit = recipe ? String(recipe.laborPerOutputBase ?? "0.00") : "0.00";
      const wasteStdPct = recipe ? String(recipe.wasteStdPct ?? "0.00") : "0.00";

      const baseUnit = baseUnitByVariant.get(variantId);

      components.push({
        variantId,
        productId: Number(c.productId),
        baseUnitId: baseUnit ? Number(baseUnit.id) : null,
        baseUnitName: baseUnit?.unitName ?? null,
        productName: c.productName,
        sku: c.sku,
        componentBaseQuantity: c.componentBaseQuantity,
        totalRequiredQty,
        onHandStock,
        shortageQty,
        suggestedBatchQty,
        isManufactured,
        recipeId: recipe ? recipe.id : null,
        recipeName: recipe ? recipe.name : null,
        requiredBatchMultiple: requiredMultiple,
        surplusBufferQty,
        laborPerUnit,
        wasteStdPct,
      });
    }

    // ⑥ تجميع المواد الخام واحتساب الاحتياج الكلي
    interface MaterialAccumulator {
      materialVariantId: number;
      materialName: string;
      sku: string;
      unitName: string;
      totalRequiredBase: Decimal;
      recipeId?: number | null;
      recipeName?: string | null;
      qtyPerOutputBase?: string | null;
      costPrice?: string | null;
      isSubstituted?: boolean;
      originalVariantId?: number | null;
      originalMaterialName?: string | null;
      originalSku?: string | null;
    }

    const getEffectiveBatchQty = (comp: (typeof components)[number]): number => {
      if (!userBatchMap) return comp.suggestedBatchQty;
      const userBatch = userBatchMap.get(comp.variantId);
      if (!userBatch || userBatch.selected === false || userBatch.batchQty <= 0) return 0;
      return userBatch.batchQty;
    };

    const getEffectiveLaborPerUnit = (comp: (typeof components)[number]): string => {
      if (!userBatchMap) return comp.laborPerUnit;
      const userBatch = userBatchMap.get(comp.variantId);
      if (userBatch?.laborPerUnit && userBatch.laborPerUnit.trim() !== "") {
        return userBatch.laborPerUnit.trim();
      }
      return comp.laborPerUnit;
    };

    const materialMap = new Map<number, MaterialAccumulator>();

    for (const comp of components) {
      if (!comp.isManufactured || !comp.recipeId) continue;
      const batchQty = getEffectiveBatchQty(comp);
      if (batchQty <= 0) continue;
      const lines = linesByRecipeId.get(comp.recipeId) ?? [];
      for (const l of lines) {
        const matVarId = Number(l.inputVariantId);
        const needed = new Decimal(l.qtyPerOutputBase).times(batchQty);
        const existing = materialMap.get(matVarId);
        if (existing) {
          existing.totalRequiredBase = existing.totalRequiredBase.plus(needed);
          if (l.isSubstituted) {
            existing.isSubstituted = true;
            existing.originalVariantId = l.originalVariantId;
            existing.originalMaterialName = l.originalMaterialName;
            existing.originalSku = l.originalSku;
          }
        } else {
          materialMap.set(matVarId, {
            materialVariantId: matVarId,
            materialName: l.materialName ?? `#${matVarId}`,
            sku: l.sku ?? "",
            unitName: l.unitName ?? "وحدة",
            totalRequiredBase: needed,
            recipeId: comp.recipeId,
            recipeName: comp.recipeName,
            qtyPerOutputBase: l.qtyPerOutputBase,
            costPrice: l.materialCostPrice,
            isSubstituted: l.isSubstituted,
            originalVariantId: l.originalVariantId,
            originalMaterialName: l.originalMaterialName,
            originalSku: l.originalSku,
          });
        }
      }
    }

    const aggregatedMaterials: AggregatedMaterialDto[] = [];
    for (const [matId, item] of Array.from(materialMap.entries())) {
      const avail = availabilityMap.get(matId)?.availableBase ?? 0;
      const reqNum = item.totalRequiredBase.toNumber();
      const isSufficient = avail >= reqNum;
      const deficitBase = isSufficient
        ? "0"
        : item.totalRequiredBase.minus(avail).toFixed(4);

      aggregatedMaterials.push({
        materialVariantId: matId,
        materialName: item.materialName,
        sku: item.sku,
        unitName: item.unitName,
        totalRequiredBase: item.totalRequiredBase.toFixed(4),
        availableInBranch: avail,
        isSufficient,
        deficitBase,
        recipeId: item.recipeId,
        recipeName: item.recipeName,
        qtyPerOutputBase: item.qtyPerOutputBase,
        costPrice: item.costPrice,
        isSubstituted: item.isSubstituted,
        originalVariantId: item.originalVariantId,
        originalMaterialName: item.originalMaterialName,
        originalSku: item.originalSku,
      });
    }

    // ⑦ احتساب السقف الممكن وعنق الزجاجة الحاكم (Governing Bottleneck)
    let maxBundlesPossible = Infinity;
    let limitingFactorName: string | null = null;
    let limitingFactorType: "RAW_MATERIAL" | "COMMERCIAL_COMPONENT" | null = null;

    // المكونات التجارية غير المصنعة
    for (const comp of components) {
      if (!comp.isManufactured) {
        const baseQty = Math.max(1, comp.componentBaseQuantity);
        const limit = Math.max(0, Math.floor(comp.onHandStock / baseQty));
        if (limit < maxBundlesPossible) {
          maxBundlesPossible = limit;
          limitingFactorName = comp.productName;
          limitingFactorType = "COMMERCIAL_COMPONENT";
        }
      }
    }

    // المواد الخام المستهلكة عبر كل مكونات البكج (مع مراعاة الرصيد الجاهز بالمخزن في وضع NET_SHORTAGE)
    const rawMaterialConsumers = new Map<
      number,
      {
        name: string;
        consumers: Array<{ compQty: number; onHand: number; scrapQty: number; qtyPerOutput: Decimal }>;
      }
    >();
    for (const comp of components) {
      if (!comp.isManufactured || !comp.recipeId) continue;
      const lines = linesByRecipeId.get(comp.recipeId) ?? [];
      const qtyByMat = new Map<number, { name: string; qtyPerOutput: Decimal }>();
      for (const l of lines) {
        const matId = Number(l.inputVariantId);
        const q = new Decimal(l.qtyPerOutputBase);
        if (q.lte(0)) continue;
        const prev = qtyByMat.get(matId);
        if (prev) {
          prev.qtyPerOutput = prev.qtyPerOutput.plus(q);
        } else {
          qtyByMat.set(matId, { name: l.materialName ?? `#${matId}`, qtyPerOutput: q });
        }
      }
      const compQty = Math.max(1, comp.componentBaseQuantity);
      const onHand = input.mode === "FULL_QUANTITY" ? 0 : Math.max(0, comp.onHandStock);
      const scrapQty = Math.max(0, Number(userBatchMap?.get(comp.variantId)?.scrapQty ?? 0));
      for (const [matId, matEntry] of Array.from(qtyByMat.entries())) {
        const cur = rawMaterialConsumers.get(matId);
        if (cur) {
          cur.consumers.push({ compQty, onHand, scrapQty, qtyPerOutput: matEntry.qtyPerOutput });
        } else {
          rawMaterialConsumers.set(matId, {
            name: matEntry.name,
            consumers: [{ compQty, onHand, scrapQty, qtyPerOutput: matEntry.qtyPerOutput }],
          });
        }
      }
    }

    for (const [matId, entry] of Array.from(rawMaterialConsumers.entries())) {
      const totalRate = entry.consumers.reduce(
        (acc, c) => acc.plus(c.qtyPerOutput.times(c.compQty)),
        new Decimal(0),
      );
      if (totalRate.gt(0)) {
        const availDec = new Decimal(Math.max(0, availabilityMap.get(matId)?.availableBase ?? 0));
        const maxOnHandBundles = entry.consumers.reduce(
          (mx, c) => Math.max(mx, Math.ceil(c.onHand / c.compQty)),
          0,
        );
        let lo = 0;
        let hi = Math.min(
          Number.MAX_SAFE_INTEGER,
          maxOnHandBundles + availDec.div(totalRate).floor().toNumber() + 1,
        );
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          let needed = new Decimal(0);
          for (const c of entry.consumers) {
            const mfgNeeded = Math.max(0, mid * c.compQty - c.onHand);
            if (mfgNeeded > 0) {
              needed = needed.plus(c.qtyPerOutput.times(mfgNeeded + c.scrapQty));
            }
          }
          if (needed.lte(availDec)) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        if (lo < maxBundlesPossible) {
          maxBundlesPossible = lo;
          limitingFactorName = entry.name;
          limitingFactorType = "RAW_MATERIAL";
        }
      }
    }

    if (!Number.isFinite(maxBundlesPossible)) {
      maxBundlesPossible = input.bundleQuantity;
    } else {
      maxBundlesPossible = Math.max(0, maxBundlesPossible);
    }

    // ⑧ تقدير التكاليف الإجمالية للدفعة
    let estLabor = new Decimal(0);
    let estMaterials = new Decimal(0);

    for (const comp of components) {
      if (!comp.isManufactured || !comp.recipeId) continue;
      const batchQty = getEffectiveBatchQty(comp);
      if (batchQty <= 0) continue;
      const lab = money(getEffectiveLaborPerUnit(comp)).times(batchQty);
      estLabor = estLabor.plus(lab);

      const lines = linesByRecipeId.get(comp.recipeId) ?? [];
      for (const l of lines) {
        const needed = new Decimal(l.qtyPerOutputBase).times(batchQty);
        const cost = needed.times(money(l.materialCostPrice ?? "0"));
        estMaterials = estMaterials.plus(cost);
      }
    }

    const estimatedTotalLaborCost = round2(estLabor).toFixed(2);
    const estimatedTotalMaterialsCost = round2(estMaterials).toFixed(2);
    const estimatedTotalCost = round2(estLabor.plus(estMaterials)).toFixed(2);

    return {
      bundleVariantId: input.bundleVariantId,
      bundleName: bundleRow.productName,
      bundleSku: bundleRow.sku,
      branchId: input.branchId,
      requestedBundleQty: input.bundleQuantity,
      mode: input.mode,
      components,
      aggregatedMaterials,
      maxBundlesPossible,
      limitingFactorName,
      limitingFactorType,
      estimatedTotalLaborCost,
      estimatedTotalMaterialsCost,
      estimatedTotalCost,
    };
  });
}

/**
 * إنتاج مكونات البكج دفعة واحدة داخل معاملة ذرية موحدة:
 * - ترتيب المكونات تصاعدياً بـ variantId لمنع الـ Deadlock.
 * - تنفيذ أمر إنتاج لكل مكوّن مع تشعيب مفتاح Idempotency قطعي.
 * - تخطي مزامنة البكج الفردية أثناء الحلقة.
 * - تشغيل مزامنة موحدة واحدة لجميع المخرجات في ختام المعاملة.
 */
export async function produceBundleComponents(
  input: ProduceBundleComponentsInput & { branchId: number },
  actor: Actor
): Promise<ProduceBundleComponentsResult> {
  return withTx(async (tx) => {
    // ① التحقق من البكج
    const [bundle] = await tx
      .select({
        id: productVariants.id,
        isBundle: products.isBundle,
        isActive: products.isActive,
        variantActive: productVariants.isActive,
        name: products.name,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.id, input.bundleVariantId))
      .limit(1);

    if (!bundle || !bundle.isBundle) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "المنتج المحدد ليس بكجاً",
          why: "أمر إنتاج مكونات البكج يجب أن يستهدف صنفاً مركباً",
          doThis: "اختر بكجاً صالحاً وأعد المحاولة",
        }),
      });
    }

    if (!bundle.isActive || !bundle.variantActive) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "البكج المطلوب معطّل",
          why: "منتج البكج أو متغيّره ليس نشطاً في النظام",
          doThis: "فعّل البكج أولاً في بطاقة المنتج قبل طلب ترحيل أمر الإنتاج",
        }),
      });
    }

    // التحقق من مكوّنات البكج المعتمدة لمنع تمرير أصناف دخيلة أو مكررة
    const compRows = await tx
      .select({
        componentVariantId: bundleComponents.componentVariantId,
        productName: products.name,
        productActive: products.isActive,
        variantActive: productVariants.isActive,
      })
      .from(bundleComponents)
      .innerJoin(productVariants, eq(bundleComponents.componentVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(bundleComponents.bundleVariantId, input.bundleVariantId))
      .orderBy(asc(bundleComponents.sortOrder), asc(bundleComponents.id));

    for (const c of compRows) {
      if (!c.productActive || !c.variantActive) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "مكوّن معطّل في البكج",
            why: `المكوّن «${c.productName}» أو متغيّره معطّل في النظام`,
            doThis: "فعّل المكوّن أولاً في بطاقة المنتج أو أزله من تركيبة البكج",
          }),
        });
      }
    }

    const validComponentVariantIds = new Set(compRows.map((c) => c.componentVariantId));

    const seenVariants = new Set<number>();
    for (const b of input.batches) {
      if (seenVariants.has(b.variantId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تكرار في أصناف الدفعات",
            why: `تم إرسال أكثر من دفعة للصنف #${b.variantId} في نفس الطلب`,
            doThis: "ادمج كميات الصنف في دفعة واحدة وأعد المحاولة",
          }),
        });
      }
      seenVariants.add(b.variantId);

      if (!validComponentVariantIds.has(b.variantId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "صنف غير منتمٍ للبكج",
            why: `المتغيّر #${b.variantId} ليس من مكوّنات البكج المطلوب #${input.bundleVariantId}`,
            doThis: "أزل الصنف الدخيل من قائمة الدفعات ثم أعد المحاولة",
          }),
        });
      }

      if (b.batchQty <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "كمية دفعة غير صالحة",
            why: `كمية الدفعة للصنف #${b.variantId} يجب أن تكون أكبر من الصفر`,
            doThis: "أدخل كمية صحيحة موجبة لكل دفعة إنتاج",
          }),
        });
      }

      const scrap = b.scrapQty ?? 0;
      if (!isValidBatchYield(b.batchQty, scrap)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "كمية التالف تساوي أو تتجاوز حجم الدفعة",
            why: `لا يمكن إنتاج دفعة سليمها صفر أو سالب للصنف #${b.variantId}`,
            doThis: "عدّل كمية التالف لتكون أقل قطعيّاً من حجم الدفعة الكلي",
          }),
        });
      }
    }

    // التحقق المسبق من سطور وصفات الدفعات وقابلية قسمة الكميات
    const batchRecipeIds = Array.from(new Set(input.batches.map((b) => b.recipeId)));
    const batchRecipeLines = await tx
      .select({
        recipeId: productionRecipeLines.recipeId,
        inputVariantId: productionRecipeLines.inputVariantId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
      })
      .from(productionRecipeLines)
      .where(inArray(productionRecipeLines.recipeId, batchRecipeIds))
      .orderBy(asc(productionRecipeLines.recipeId), asc(productionRecipeLines.id));

    const linesByRecipeId = new Map<number, typeof batchRecipeLines>();
    for (const l of batchRecipeLines) {
      const arr = linesByRecipeId.get(l.recipeId) ?? [];
      arr.push(l);
      linesByRecipeId.set(l.recipeId, arr);
    }

    for (const b of input.batches) {
      const lines = linesByRecipeId.get(b.recipeId) ?? [];
      if (lines.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "الوصفة بلا مكوّنات",
            why: `الوصفة #${b.recipeId} للصنف #${b.variantId} لا تحتوي على أي بنود مدخلات`,
            doThis: "أضف مكوّنات للوصفة أولاً ثم أعد طلب الإنتاج",
          }),
        });
      }
      const batchInputIds = new Set(lines.map((l) => Number(l.inputVariantId)));
      const relevantSubs = [
        ...(input.materialSubstitutions ?? []),
        ...(b.materialSubstitutions ?? []),
      ].filter(
        (s) =>
          batchInputIds.has(Number(s.originalVariantId)) &&
          (s.recipeId == null || Number(s.recipeId) === b.recipeId)
      );
      const subMap = new Map(relevantSubs.map((s) => [Number(s.originalVariantId), s]));
      const compCoeffs = lines.map((l) => {
        const sub = subMap.get(Number(l.inputVariantId));
        return sub && sub.qtyPerOutputBase != null && String(sub.qtyPerOutputBase).trim() !== ""
          ? String(sub.qtyPerOutputBase)
          : String(l.qtyPerOutputBase);
      });
      const reqMultiple = requiredBatchMultiple(compCoeffs);
      if (reqMultiple <= 0 || b.batchQty % reqMultiple !== 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "كمية دفعة غير متوافقة مع مضاعفات الوصفة",
            why: reqMultiple <= 0
              ? `معاملات مكونات دفعة الصنف #${b.variantId} لا تنتج كمية اساس صحيحة`
              : `دفعة الصنف #${b.variantId} تقبل فقط مضاعفات الرقم ${reqMultiple} (الكمية المطلوبة: ${b.batchQty})`,
            doThis: reqMultiple > 0
              ? `عدل كمية الدفعة لتكون من مضاعفات ${reqMultiple}`
              : "راجع كميات مكونات الوصفة او البديل المختار بحيث لا تتجاوز اربع منازل عشرية",
          }),
        });
      }
    }

    const dateStr = toDateStr().replace(/-/g, "");
    const reqHash = createHash("sha256").update(input.clientRequestId).digest("hex").slice(0, 8);
    const bundleDocGroupRef = `BND-${input.branchId}-${dateStr}-${reqHash}`;

    // ② ترتيب الدفعات تصاعدياً بـ variantId لضمان ترتيب قفل متطابق ومنع الـ Deadlock
    const sortedBatches = [...input.batches].sort((a, b) => a.variantId - b.variantId);

    const subVariantIds = [
      ...(input.materialSubstitutions ?? []).map((s) => Number(s.substituteVariantId)),
      ...input.batches.flatMap((b) => (b.materialSubstitutions ?? []).map((s) => Number(s.substituteVariantId))),
    ];

    // جمع كافة المتغيرات المشتركة في العملية وقفلها حتمياً بالترتيب الحاكم لمنع الـ Deadlock
    const allVariantIdsToLock = collectBundleProductionLockVariantIds({
      bundleVariantId: input.bundleVariantId,
      batchVariantIds: sortedBatches.map((b) => b.variantId),
      recipeInputVariantIds: batchRecipeLines.map((l) => Number(l.inputVariantId)),
      substituteVariantIds: subVariantIds,
    });

    await lockProductionInventoryScope(tx, allVariantIdsToLock, sortedBatches.map(b => b.variantId));
    if (allVariantIdsToLock.length > 0) {
      // ٣. ضمان وقفل أرصدة الفرع تصاعدياً (variantId ASC, branchId ASC)
      await ensureBranchStockRows(tx, allVariantIdsToLock, input.branchId);
      await tx
        .select({ id: branchStock.id })
        .from(branchStock)
        .where(
          and(
            eq(branchStock.branchId, input.branchId),
            inArray(branchStock.variantId, allVariantIdsToLock)
          )
        )
        .orderBy(asc(branchStock.variantId), asc(branchStock.branchId))
        .for("update");
    }

    // استخراج أسماء المنتجات للعرض والتوثيق
    const variantIds = sortedBatches.map((b) => b.variantId);
    const prodVariants = await tx
      .select({
        variantId: productVariants.id,
        productName: products.name,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, variantIds))
      .orderBy(asc(productVariants.id));

    const variantNameMap = new Map<number, string>(
      prodVariants.map((v) => [v.variantId, v.productName])
    );

    // ③ تنفيذ أوامر الإنتاج تسلسلياً داخل نفس المعاملة مع تخطي مزامنة البكج
    const orders: ProduceBundleComponentsResult["orders"] = [];
    let totalCostAccumulator = new Decimal(0);

    for (const batch of sortedBatches) {
      const subRequestId = deriveBundleComponentSubRequestId(input.clientRequestId, batch.variantId);
      const prodName = variantNameMap.get(batch.variantId) ?? `#${batch.variantId}`;
      const batchNotes = input.notes?.trim()
        ? `${input.notes.trim()} [حزمة ${bundleDocGroupRef} - بكج: ${bundle.name} (#${input.bundleVariantId})]`
        : `إنتاج مكوّن ${prodName} لحزمة بكج: ${bundle.name} [حزمة ${bundleDocGroupRef} - بكج #${input.bundleVariantId}]`;

      const rawLabor = batch.laborPerUnit != null ? String(batch.laborPerUnit).trim() : undefined;
      const cleanLabor = rawLabor && rawLabor !== "" ? rawLabor : undefined;

      const batchLines = linesByRecipeId.get(batch.recipeId) ?? [];
      const batchInputIds = new Set(batchLines.map((l) => Number(l.inputVariantId)));
      const rawSubs = [
        ...(input.materialSubstitutions ?? []),
        ...(batch.materialSubstitutions ?? []),
      ].filter(
        (s) =>
          batchInputIds.has(Number(s.originalVariantId)) &&
          (s.recipeId == null || Number(s.recipeId) === batch.recipeId)
      );

      const relevantSubs: MaterialSubstitutionItem[] = rawSubs.map((s) => {
        const line = batchLines.find((l) => Number(l.inputVariantId) === Number(s.originalVariantId));
        return {
          recipeId: batch.recipeId,
          originalVariantId: Number(s.originalVariantId),
          substituteVariantId: Number(s.substituteVariantId),
          substituteProductUnitId: s.substituteProductUnitId ?? null,
          qtyPerOutputBase:
            s.qtyPerOutputBase != null && String(s.qtyPerOutputBase).trim() !== ""
              ? String(s.qtyPerOutputBase)
              : line
              ? String(line.qtyPerOutputBase)
              : String(s.qtyPerOutputBase),
        };
      });

      const prodResult = await createProductionInTx(
        tx,
        {
          branchId: input.branchId,
          clientRequestId: subRequestId,
          notes: batchNotes,
          linkedWorkOrderId: input.linkedWorkOrderId ?? null,
          run: {
            recipeId: batch.recipeId,
            batchQty: batch.batchQty,
            scrapQty: batch.scrapQty ?? 0,
            laborPerUnit: cleanLabor,
            materialSubstitutions: relevantSubs.length > 0 ? relevantSubs : undefined,
          },
        },
        actor,
        { skipBundleSync: true },
      );

      const goodQty = batch.batchQty - (batch.scrapQty ?? 0);
      orders.push({
        productionOrderId: prodResult.productionOrderId,
        docNumber: prodResult.docNumber,
        variantId: batch.variantId,
        productName: prodName,
        goodQty,
        totalCost: prodResult.totalCost,
      });

      totalCostAccumulator = totalCostAccumulator.plus(money(prodResult.totalCost));
    }

    // ④ مزامنة ختامية موحدة لكافة البكجات المتأثرة
    const costMap = await syncProductionBundleCosts(tx, variantIds);

    // ⑤ قراءة التكلفة المحدثة للبكج الناتج
    const updatedBundleUnitCost = costMap.get(input.bundleVariantId) ?? "0.00";

    return {
      bundleVariantId: input.bundleVariantId,
      bundleDocGroupRef,
      orders,
      totalCostAllOrders: round2(totalCostAccumulator).toFixed(2),
      updatedBundleUnitCost,
    };
  });
}
