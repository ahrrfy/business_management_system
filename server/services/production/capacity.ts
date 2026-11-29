/**
 * capacity — «كم أستطيع أن أُنتج الآن؟» جواباً صريحاً من الخادم، لا استنتاجاً من الشاشة.
 *
 * ## لماذا endpoint مستقلّ عن `runPreview`
 * `runPreview` يُجيب عن سؤالٍ آخر: «هل هذه الدفعة **بعينها** صالحة؟» — ولذلك **يرمي** عند
 * أوّل مخالفة (كمية خارج الدقة، وصفة معطّلة…). فهو عاجزٌ بنيوياً عن إخبارك بالحدّ الممكن حين
 * تكون دفعتك الحالية غير صالحة — وهي **بالضبط** اللحظة التي تحتاج فيها الجواب.
 * هذه الدالّة لا ترمي على دفعةٍ إطلاقاً: لا تأخذ دفعةً أصلاً، بل تحسب السقف والمضاعف معاً.
 *
 * ## السقف وقابلية التنفيذ
 *  ١) **الكفاية**: أقلّ `المتاح ÷ معامل المكوّن` عبر كل المكوّنات (المكوّن الحادّ يُسمّى).
 *  ٢) **دقة الوصفة**: المخزون يقبل أربعة منازل؛ كل دفعة ناتج صحيحة تقبل معاملاً صالحاً.
 * تبقى حقول المضاعف متوافقة مع الشاشات، وقيمتها للوصفة الصالحة 1.
 */
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { eq, inArray } from "drizzle-orm";
import type { MaterialSubstitutionItem } from "../../../shared/recipeSubstitutionTypes";
import {
  productUnits,
  productVariants,
  products,
  productionRecipeLines,
  productionRecipes,
} from "../../../drizzle/schema";
import { batchMultipleNote, largestValidBatchAtMost, requiredBatchMultiple } from "../../../shared/batchDivisibility";
import { appErrorMessage } from "../../../shared/errors";
import { loadVariantAvailability } from "../catalog/variantAvailability";
import { withTx } from "../tx";

export interface RecipeCapacityComponent {
  variantId: number;
  productName: string | null;
  sku: string | null;
  /** معامل الوصفة: كم وحدة أساس من هذا المكوّن لكل وحدة ناتج. */
  perOutputBase: string;
  /** المتاح في الفرع بالوحدة الأساس. */
  available: number;
  /** أقصى دفعة يسمح بها هذا المكوّن وحده (قبل قصّ المضاعف). */
  maxBatchFromThis: number;
  /** هل هذا المكوّن هو الحادّ (المحدِّد للسقف)؟ */
  isLimiting: boolean;
  /** المضاعف الذي يفرضه معامِل هذا المكوّن وحده (1 = لا قيد). */
  batchMultiple: number;
}

export interface RecipeCapacityResult {
  recipeId: number;
  recipeName: string | null;
  isActive: boolean;
  outputName: string | null;
  outputUnitName: string | null;
  /** المضاعف المطلوب للوصفة كاملةً — الدفعة يجب أن تكون من مضاعفاته. */
  batchMultiple: number;
  /** جملة عربية جاهزة تشرح القيد، أو null حين لا قيد. */
  batchMultipleNote: string | null;
  /** السقف الذي يسمح به المخزون وحده (بلا قصّ على المضاعف). */
  maxByStock: number;
  /** ⭐ الأقصى القابل للإنتاج فعلاً = `maxByStock` مقصوصاً على المضاعف. */
  maxBatch: number;
  /** اسم المكوّن الذي يحدّ السقف — كي يعرف المستعمل ماذا يشتري. */
  limitingComponent: string | null;
  components: RecipeCapacityComponent[];
}

export async function recipeCapacity(args: {
  recipeId: number;
  branchId: number;
  materialSubstitutions?: MaterialSubstitutionItem[] | null;
}): Promise<RecipeCapacityResult> {
  return withTx(async (tx) => {
    const head = (
      await tx
        .select({
          id: productionRecipes.id,
          name: productionRecipes.name,
          isActive: productionRecipes.isActive,
          outputName: products.name,
          outputIsService: products.isService,
          outputIsBundle: products.isBundle,
          outputIsConsignment: products.isConsignment,
          outputUnitName: productUnits.unitName,
        })
        .from(productionRecipes)
        .leftJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
        .leftJoin(products, eq(productVariants.productId, products.id))
        .leftJoin(productUnits, eq(productionRecipes.outputProductUnitId, productUnits.id))
        .where(eq(productionRecipes.id, args.recipeId))
        .limit(1)
    )[0];
    if (!head) throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });
    if (head.outputIsService) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن حساب طاقة إنتاج لوصفة خدمة",
          why: "ناتج الوصفة منتج خدمي لا يُخزَّن — تُستهلك مكوّناته تلقائياً لحظة بيع الخدمة",
          doThis: "استعمل وصفة الخدمة من فاتورة البيع، أو اختر وصفةً ناتجها صنف مخزني",
        }),
      });
    }
    if (head.outputIsBundle) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن حساب طاقة إنتاج لوصفة بكج",
          why: "البكج تجميعٌ يُوسَّع إلى مكوّناته عند البيع ولا يُخزَّن كناتج تصنيع مستقل",
          doThis: "استعمل البكج من فاتورة البيع، أو اختر وصفةً ناتجها صنف مخزني",
        }),
      });
    }
    if (head.outputIsConsignment) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن حساب طاقة إنتاج لوصفة بضاعة أمانة",
          why: "ناتج الأمانة أصل غير مملوك للمنشأة ولا يدخل تصنيع المخزون أو WAVG المملوك",
          doThis: "اختر وصفةً ناتجها صنف مخزني مملوك للمنشأة",
        }),
      });
    }

    const recLines = await tx
      .select({
        inputVariantId: productionRecipeLines.inputVariantId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        productName: products.name,
        sku: productVariants.sku,
      })
      .from(productionRecipeLines)
      .leftJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productionRecipeLines.recipeId, args.recipeId))
      .orderBy(productionRecipeLines.id);

    // وصفةٌ بلا مكوّنات لا تُنتِج شيئاً — تُعلَن صفراً بدل سقفٍ لا نهائيّ كاذب.
    if (!recLines.length) {
      return {
        recipeId: Number(head.id), recipeName: head.name ?? null, isActive: !!head.isActive,
        outputName: head.outputName ?? null, outputUnitName: head.outputUnitName ?? null,
        batchMultiple: 1, batchMultipleNote: null,
        maxByStock: 0, maxBatch: 0, limitingComponent: null, components: [],
      };
    }

    const substitutions = args.materialSubstitutions ?? [];
    const subMap = new Map<number, MaterialSubstitutionItem>();
    for (const s of substitutions) {
      const origId = Number(s.originalVariantId);
      const subId = Number(s.substituteVariantId);
      if (origId > 0 && subId > 0 && origId !== subId) subMap.set(origId, s);
    }
    const subDetailMap = new Map<
      number,
      { id: number; sku: string | null; productName: string | null; eligible: boolean }
    >();
    if (subMap.size > 0) {
      const subVarIds = Array.from(new Set(Array.from(subMap.values()).map((s) => Number(s.substituteVariantId))));
      const subRows = await tx
        .select({
          id: productVariants.id,
          sku: productVariants.sku,
          variantActive: productVariants.isActive,
          productName: products.name,
          productActive: products.isActive,
          isService: products.isService,
          isBundle: products.isBundle,
          isConsignment: products.isConsignment,
        })
        .from(productVariants)
        .leftJoin(products, eq(productVariants.productId, products.id))
        .where(inArray(productVariants.id, subVarIds));
      for (const r of subRows as any[]) {
        subDetailMap.set(Number(r.id), {
          id: Number(r.id),
          sku: r.sku ?? null,
          productName: r.productName ?? null,
          eligible: Boolean(r.productActive && r.variantActive && !r.isService && !r.isBundle && !r.isConsignment),
        });
      }
    }

    const effectiveLines = recLines.map((l: any) => {
      const origId = Number(l.inputVariantId);
      const sub = subMap.get(origId);
      if (!sub) return l;
      const subId = Number(sub.substituteVariantId);
      const detail = subDetailMap.get(subId);
      let nextQty = String(l.qtyPerOutputBase);
      if (sub.qtyPerOutputBase) {
        try {
          const d = new Decimal(sub.qtyPerOutputBase);
          if (d.gt(0) && d.decimalPlaces() <= 4) nextQty = String(sub.qtyPerOutputBase);
        } catch {
          // keep recipe line coefficient if malformed
        }
      }
      return {
        inputVariantId: subId,
        qtyPerOutputBase: nextQty,
        productName: detail?.productName ?? `بديل #${subId}`,
        sku: detail?.sku ?? null,
        ineligibleSubstitute: !detail?.eligible,
      };
    });

    const coefficients = effectiveLines.map((l: any) => String(l.qtyPerOutputBase));
    const multiple = requiredBatchMultiple(coefficients);

    const inVarIds = Array.from(new Set(effectiveLines.map((l: any) => Number(l.inputVariantId))));
    const availMap = new Map<number, number>();
    const availability = await loadVariantAvailability(
      tx,
      args.branchId,
      inVarIds,
    );
    for (const variantId of inVarIds) {
      const subDetail = subDetailMap.get(variantId);
      availMap.set(
        variantId,
        subDetail && !subDetail.eligible ? 0 : (availability.get(variantId)?.availableBase ?? 0),
      );
    }

    const byVariant = new Map<
      number,
      { coefSum: Decimal; lineCoefs: string[]; productName: string | null; sku: string | null }
    >();
    for (const l of effectiveLines as any[]) {
      const variantId = Number(l.inputVariantId);
      const coef = new Decimal(l.qtyPerOutputBase);
      const prev = byVariant.get(variantId);
      if (prev) {
        prev.coefSum = prev.coefSum.plus(coef);
        prev.lineCoefs.push(String(l.qtyPerOutputBase));
      } else {
        byVariant.set(variantId, {
          coefSum: coef,
          lineCoefs: [String(l.qtyPerOutputBase)],
          productName: l.productName ?? null,
          sku: l.sku ?? null,
        });
      }
    }

    let maxByStock = Number.POSITIVE_INFINITY;
    const raw = Array.from(byVariant.entries()).map(([variantId, agg]) => {
      const available = Math.max(0, availMap.get(variantId) ?? 0);
      // معامِلٌ ≤ 0 لا يقيّد شيئاً (لا يُستهلك) — لا يُدخِل قسمةً على صفر.
      const maxFromThis = agg.coefSum.gt(0)
        ? Math.floor(new Decimal(available).div(agg.coefSum).toNumber())
        : Number.POSITIVE_INFINITY;
      if (maxFromThis < maxByStock) maxByStock = maxFromThis;
      return {
        variantId,
        productName: agg.productName,
        sku: agg.sku,
        /** مجموع ما تستهلكه الوصفة من هذا المتغيّر لكل وحدة ناتج (عبر كل أسطره). */
        perOutputBase: agg.coefSum.toString(),
        available,
        maxBatchFromThis: maxFromThis,
        batchMultiple: requiredBatchMultiple(agg.lineCoefs),
      };
    });

    const stockCap = Number.isFinite(maxByStock) ? Math.max(0, maxByStock) : 0;
    const components: RecipeCapacityComponent[] = raw.map((c) => ({
      ...c,
      maxBatchFromThis: Number.isFinite(c.maxBatchFromThis) ? c.maxBatchFromThis : 0,
      isLimiting: c.maxBatchFromThis === maxByStock,
    }));
    const limiting = components.find((c) => c.isLimiting) ?? null;

    return {
      recipeId: Number(head.id),
      recipeName: head.name ?? null,
      isActive: !!head.isActive,
      outputName: head.outputName ?? null,
      outputUnitName: head.outputUnitName ?? null,
      batchMultiple: multiple,
      batchMultipleNote: batchMultipleNote(multiple),
      maxByStock: stockCap,
      maxBatch: largestValidBatchAtMost(stockCap, multiple),
      limitingComponent: limiting?.productName ?? null,
      components,
    };
  });
}
