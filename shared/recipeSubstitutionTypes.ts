import Decimal from "decimal.js";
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
    substitutionRatio: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,6})?$/, "معامل الاستبدال غير صالح")
      .refine((v) => Number(v) > 0, "معامل الاستبدال يجب أن يكون أكبر من صفر")
      .nullish(),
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
 * يحسب الكمية الفعّالة بالوحدة الأساس لسطر وصفة مستبدَل:
 * - إذا كان الاستبدال مقيداً بوصفة (sub.recipeId != null): يستخدم sub.qtyPerOutputBase الصريح لتلك الوصفة.
 * - إذا كان الاستبدال شاملاً للطقم (sub.recipeId == null): يحافظ على كمية كل وصفة على حدة (lineQtyPerOutputBase)،
 *   ويضربها في sub.substitutionRatio فقط عند تغيير معامل الوحدة/النسبة في حوار الاستبدال الشامل.
 */
export function effectiveSubstitutedLineQty(
  lineQtyPerOutputBase: string,
  sub: Pick<MaterialSubstitutionItem, "recipeId" | "qtyPerOutputBase" | "substitutionRatio">,
): string {
  if (sub.recipeId != null) {
    return sub.qtyPerOutputBase != null && String(sub.qtyPerOutputBase).trim() !== ""
      ? String(sub.qtyPerOutputBase)
      : String(lineQtyPerOutputBase);
  }
  if (sub.substitutionRatio != null && String(sub.substitutionRatio).trim() !== "") {
    const ratio = new Decimal(String(sub.substitutionRatio).trim());
    if (ratio.gt(0) && !ratio.eq(1)) {
      return new Decimal(String(lineQtyPerOutputBase))
        .times(ratio)
        .toDecimalPlaces(4)
        .toFixed(4);
    }
  }
  return String(lineQtyPerOutputBase);
}

/**
 * يدمج استبدال مادة خام جديداً في قائمة استبدالات الطقم دون إبقاء إدخالات متداخلة:
 * - الاستبدال الشامل للطقم (recipeId == null) يحلّ محلّ كل الاستبدالات السابقة لنفس المادة الأصلية (شاملةً أو مقيدةً بوصفة).
 * - الاستبدال المقيد بوصفة (recipeId != null) يحلّ محلّ استبدال نفس الوصفة فقط، مع إبقاء أي استبدال شامل لباقي الوصفات
 *   بحيث يحافظ على recipeId == null (فلا تُنسخ كمية وصفة واحدة إلى وصفة أخرى).
 */
export function upsertBundleMaterialSubstitution(
  existing: readonly MaterialSubstitutionItem[],
  next: MaterialSubstitutionItem,
): MaterialSubstitutionItem[] {
  const origId = Number(next.originalVariantId);
  if (next.recipeId == null) {
    return [
      ...existing.filter((s) => Number(s.originalVariantId) !== origId),
      next,
    ];
  }
  const targetRecipeId = Number(next.recipeId);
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
 * مع إعطاء الأولوية للاستبدال المقيد بالوصفة على الاستبدال الشامل للطقم،
 * والحفاظ على recipeId الأصلي للعنصر الفائز حتى تميّز طبقات الاحتساب بين الشامل والمقيد.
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
    return { ...chosen };
  });
}
