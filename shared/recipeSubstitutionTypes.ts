import { z } from "zod";

/**
 * مخطط عنصر استبدال مادة خام في أمر تشغيل/وصفة.
 */
export const materialSubstitutionItemSchema = z
  .object({
    recipeId: z.number().int().positive().nullish(),
    originalVariantId: z.number().int().positive("معرف المادة الأصلية غير صالح"),
    substituteVariantId: z.number().int().positive("معرف المادة البديلة غير صالح"),
    substituteProductUnitId: z.number().int().positive().nullish(),
    qtyPerOutputBase: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,4})?$/, "الكمية يجب أن تكون رقماً موجباً بأربع منازل عشرية كحد أقصى")
      .refine((v) => Number(v) > 0, "الكمية يجب أن تكون أكبر من صفر"),
  })
  .refine((data) => data.originalVariantId !== data.substituteVariantId, {
    message: "المادة البديلة لا يمكن أن تكون نفس المادة الأصلية",
    path: ["substituteVariantId"],
  });
export type MaterialSubstitutionItem = z.infer<typeof materialSubstitutionItemSchema>;

/**
 * مخطط مدخلات الاستبدال الدائم لمادة في وصفة إنتاج مع الحفظ الذري.
 */
export const substituteRecipeMaterialInputSchema = z
  .object({
    recipeId: z.number().int().positive("معرف الوصفة غير صالح"),
    originalVariantId: z.number().int().positive("معرف المادة الأصلية غير صالح"),
    substituteVariantId: z.number().int().positive("معرف المادة البديلة غير صالح"),
    substituteProductUnitId: z.number().int().positive().nullish(),
    qtyPerOutputBase: z
      .preprocess(
        (v) => (typeof v === "string" && v.trim() === "" ? null : typeof v === "string" ? v.trim() : v),
        z
          .string()
          .regex(/^\d+(\.\d{1,4})?$/, "الكمية يجب أن تكون رقماً موجباً بأربع منازل عشرية كحد أقصى")
          .refine((v) => Number(v) > 0, "الكمية يجب أن تكون أكبر من صفر")
          .nullish(),
      ),
    notes: z.string().max(500, "الملاحظة لا تتجاوز 500 حرف").nullish(),
    reason: z.string().max(255, "سبب الاستبدال لا يتجاوز 255 حرفاً").nullish(),
    branchId: z.number().int().positive().nullish(),
  })
  .refine((data) => data.originalVariantId !== data.substituteVariantId, {
    message: "المادة البديلة لا يمكن أن تكون نفس المادة الأصلية",
    path: ["substituteVariantId"],
  });
export type SubstituteRecipeMaterialInput = z.infer<typeof substituteRecipeMaterialInputSchema>;

/**
 * نتيجة الاستبدال الذري لمادة الوصفة.
 */
export interface SubstituteRecipeMaterialResult {
  success: boolean;
  recipeId: number;
  originalVariantId: number;
  substituteVariantId: number;
  qtyPerOutputBase: string;
  recipeName: string;
  outputVariantId: number;
  auditLogged: boolean;
  noteRecorded: boolean;
}

/**
 * يدمج استبدال مادة خام جديداً في قائمة استبدالات الطقم دون إبقاء إدخالات متداخلة:
 * - الاستبدال الشامل للطقم (recipeId == null) يحلّ محلّ كل الاستبدالات السابقة لنفس المادة الأصلية (شاملةً أو مقيدةً بوصفة).
 * - الاستبدال المقيد بوصفة (recipeId != null) يحلّ محلّ استبدال نفس الوصفة، وإذا وُجد استبدال شامل سابق لنفس المادة
 *   مع تمرير وصفات الطقم الفعّالة يُفكّك الشامل إلى باقي الوصفات كي لا تتداخل نطاقات نفس المادة.
 */
export function upsertBundleMaterialSubstitution(
  existing: readonly MaterialSubstitutionItem[],
  next: MaterialSubstitutionItem,
  allBundleRecipeIds?: readonly number[],
): MaterialSubstitutionItem[] {
  const origId = Number(next.originalVariantId);
  if (next.recipeId == null) {
    return [
      ...existing.filter((s) => Number(s.originalVariantId) !== origId),
      next,
    ];
  }
  const targetRecipeId = Number(next.recipeId);
  const priorBundleWide = existing.find(
    (s) => Number(s.originalVariantId) === origId && s.recipeId == null,
  );
  if (priorBundleWide && allBundleRecipeIds && allBundleRecipeIds.length > 0) {
    const distinctOtherRecipes = Array.from(
      new Set(
        allBundleRecipeIds
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0 && id !== targetRecipeId),
      ),
    );
    const existingScopedRecipes = new Set(
      existing
        .filter(
          (s) =>
            Number(s.originalVariantId) === origId &&
            s.recipeId != null &&
            Number(s.recipeId) !== targetRecipeId,
        )
        .map((s) => Number(s.recipeId)),
    );
    const withoutTargetOrBundleWide = existing.filter(
      (s) =>
        !(
          Number(s.originalVariantId) === origId &&
          (s.recipeId == null || Number(s.recipeId) === targetRecipeId)
        ),
    );
    const expandedFromBundleWide = distinctOtherRecipes
      .filter((id) => !existingScopedRecipes.has(id))
      .map((recipeId) => ({ ...priorBundleWide, recipeId }));
    return [...withoutTargetOrBundleWide, ...expandedFromBundleWide, next];
  }
  return [
    ...existing.filter(
      (s) =>
        !(
          Number(s.originalVariantId) === origId &&
          s.recipeId != null &&
          Number(s.recipeId) === targetRecipeId
        ),
    ),
    next,
  ];
}

/**
 * يحلّ الاستبدالات الفعّالة لوصفة محددة بحيث يخرج عنصر واحد على الأكثر لكل originalVariantId،
 * مع إعطاء الأولوية للاستبدال المقيد بالوصفة على الاستبدال الشامل للطقم.
 */
export function resolveRecipeSubstitutions(
  substitutions: readonly MaterialSubstitutionItem[],
  recipeId: number,
  allowedOriginalVariantIds?: ReadonlySet<number>,
): MaterialSubstitutionItem[] {
  const targetRecipeId = Number(recipeId);
  const bundleWideByOrig = new Map<number, MaterialSubstitutionItem>();
  const scopedByOrig = new Map<number, MaterialSubstitutionItem>();
  for (const s of substitutions) {
    const origId = Number(s.originalVariantId);
    if (allowedOriginalVariantIds && !allowedOriginalVariantIds.has(origId)) {
      continue;
    }
    if (s.recipeId == null) {
      bundleWideByOrig.set(origId, s);
    } else if (Number(s.recipeId) === targetRecipeId) {
      scopedByOrig.set(origId, s);
    }
  }
  const orderedOrigIds = Array.from(
    new Set([
      ...Array.from(bundleWideByOrig.keys()),
      ...Array.from(scopedByOrig.keys()),
    ]),
  );
  return orderedOrigIds.map((origId) => {
    const chosen = scopedByOrig.get(origId) ?? bundleWideByOrig.get(origId)!;
    return { ...chosen, recipeId: targetRecipeId };
  });
}
