import { readEconomicVariant, type EconomicInventoryScope } from "./economicOwnership";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  isMaterialStockUsage,
  isOperatingSupplyStockUsage,
  isSellableStockUsage,
} from "@shared/stockUsage";
import { asc, inArray } from "drizzle-orm";

import { productVariants, products } from "../../../drizzle/schema";
import type { Tx } from "../../db";

export interface StockedOwnedMaterial {
  id: number;
  name: string;
  costPrice: string;
}

export interface StockedOwnedMaterialOptions {
  /**
   * يسمح بالخمول فقط لعكس استهلاك تاريخي؛ حراس service/bundle/consignment تبقى صارمة.
   */
  allowInactiveVariantIds?: readonly number[];
  economicScope?: EconomicInventoryScope;
  /**
   * - `material` (افتراضي): المواد الخام والأصناف مزدوجة الاستخدام فقط (`MATERIAL_ONLY` / `SALE_AND_MATERIAL` / `NULL`).
   * - `material_or_consumable`: يضمّ مستلزمات التشغيل (`OPERATING_SUPPLY`) عند الإقرار الصريح باستهلاك مستهلكات إنتاجية.
   * - `sellable`: الأصناف القابلة للبيع.
   * - `none`: يتخطّى فحص تصنيف الاستخدام مع الإبقاء على حراس الخدمة/البكج/الأمانة.
   */
  usageCheck?: "material" | "material_or_consumable" | "sellable" | "none";
}

/**
 * مواد الوصفات وأوامر الشغل يجب أن تكون مخزوناً مملوكاً فعلياً.
 *
 * إعادة التحقق وقت الاستهلاك مقصودة: قد تتغير حالة المنتج بعد تعريف الوصفة، ولا يجوز عندها
 * ترحيل COGS مقابل حركة no-op لخدمة، أو استهلاك بكج بلا رصيد ذاتي، أو أصل أمانة كأنه ملكنا.
 */
export async function assertStockedOwnedMaterials(
  tx: Tx,
  variantIds: readonly number[],
  context = "المادة",
  options: StockedOwnedMaterialOptions = {},
): Promise<Map<number, StockedOwnedMaterial>> {
  const ids = Array.from(new Set(variantIds.map(Number))).sort((a, b) => a - b);
  if (!ids.length) return new Map();
  const scopedVariants = options.economicScope ? [] as Awaited<ReturnType<typeof readEconomicVariant>>[] : null;
  if (scopedVariants && options.economicScope) {
    for (const id of ids) scopedVariants.push(await readEconomicVariant(tx, options.economicScope, id));
  }
  const allowInactive = new Set(
    (options.allowInactiveVariantIds ?? []).map(Number),
  );

  // قفل الكتالوج الحاكم: products أولاً ثم productVariants، وكلاهما تصاعدي.
  // القراءة التمهيدية لا تقرر الأهلية؛ تستخرج الربط فقط، ثم نطابقه بعد current reads.
  const refs = scopedVariants ? scopedVariants.map(v => ({ id: v.id, productId: v.productId })) : await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, ids))
    .orderBy(asc(productVariants.id));
  const refByVariant = new Map(
    refs.map((row) => [Number(row.id), Number(row.productId)]),
  );
  const missingBeforeLock = ids.filter((id) => !refByVariant.has(id));
  if (missingBeforeLock.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `تعذّر العثور على ${context}`,
        why: `المعرّفات غير موجودة: ${missingBeforeLock.map((id) => `#${id}`).join("، ")}`,
        doThis: "حدّث الوصفة واختر مواد موجودة ثم أعد المحاولة",
      }),
    });
  }

  const productIds = Array.from(new Set(refByVariant.values())).sort(
    (a, b) => a - b,
  );
  const lockedProducts = scopedVariants ? scopedVariants.map(v => v.product) : await tx
    .select({
      id: products.id,
      name: products.name,
      isActive: products.isActive,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
      stockUsage: products.stockUsage,
    })
    .from(products)
    .where(inArray(products.id, productIds))
    .orderBy(asc(products.id))
    .for("update");
  const productById = new Map(
    lockedProducts.map((product) => [Number(product.id), product]),
  );

  const lockedVariants = scopedVariants ?? await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      isActive: productVariants.isActive,
      costPrice: productVariants.costPrice,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, ids))
    .orderBy(asc(productVariants.id))
    .for("update");
  const variantById = new Map(
    lockedVariants.map((variant) => [Number(variant.id), variant]),
  );

  const byId = new Map<number, StockedOwnedMaterial>();
  for (const id of ids) {
    const variant = variantById.get(id);
    if (!variant) continue;
    const expectedProductId = refByVariant.get(id)!;
    const actualProductId = Number(variant.productId);
    if (actualProductId !== expectedProductId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تغيّر ربط ${context} #${id} أثناء التحقق`,
          why: "نُقل المتغيّر إلى منتج آخر قبل اكتمال أقفال الكتالوج",
          doThis: "حدّث الصفحة ثم أعد اختيار المادة",
        }),
      });
    }
    const product = productById.get(actualProductId);
    if (!product) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تعذّر تثبيت ${context} #${id}`,
          why: "لم يعد المنتج المرتبط مطابقاً لنطاق الأقفال",
          doThis: "حدّث الصفحة ثم أعد اختيار المادة",
        }),
      });
    }
    const name = product.name || `#${id}`;
    // NULL في قواعد قديمة لا يُعدّ تفعيلًا؛ الفشل المغلق يمنع مادة غير مؤكدة الحالة.
    if (
      (variant.isActive !== true || product.isActive !== true) &&
      !allowInactive.has(id)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر استهلاك ${context} «${name}»`,
          why: "المنتج أو متغيّره معطّل",
          doThis: "فعّل المنتج ومتغيّره أو استبدل المادة في الوصفة",
        }),
      });
    }
    if (product.isService) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `${context} «${name}» ليست مادة مخزنية`,
          why: "الصنف مصنّف كخدمة بلا رصيد مخزون",
          doThis: "اختر صنفاً مخزنياً مملوكاً كمادة خام",
        }),
      });
    }
    if (product.isBundle) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `${context} «${name}» ليست مادة مخزنية مباشرة`,
          why: "الصنف بكج ورصيده مستمد من مكوّناته",
          doThis: "استخدم المكوّن المخزني داخل الوصفة بدلاً من البكج",
        }),
      });
    }
    if (product.isConsignment) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر استهلاك ${context} «${name}»`,
          why: "الصنف بضاعة أمانة وليست أصلاً مملوكاً للمنشأة",
          doThis: "استخدم مادة مملوكة أو سوِّ وضع الأمانة أولاً",
        }),
      });
    }
    const usageCheck = options.usageCheck ?? "material";
    if (!allowInactive.has(id) && usageCheck === "material" && !isMaterialStockUsage(product.stockUsage)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر استهلاك ${context} «${name}»`,
          why: "تصنيف استخدام الصنف المخزني لا يسمح باستهلاكه كمادة إنتاج (مخصّص للبيع فقط أو مستلزم تشغيل)",
          doThis: "اختر مادة خاماً أو صنفاً مزدوج الاستخدام، أو حدّث تصنيف الاستخدام للصنف",
        }),
      });
    }
    if (
      !allowInactive.has(id) &&
      usageCheck === "material_or_consumable" &&
      !isMaterialStockUsage(product.stockUsage) &&
      !isOperatingSupplyStockUsage(product.stockUsage)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر استهلاك ${context} «${name}»`,
          why: "تصنيف استخدام الصنف مخصّص للبيع المباشر فقط ولا يسمح باستهلاكه كمادة خام أو مستهلك إنتاج",
          doThis: "اختر مادة خاماً أو مستلزم تشغيل أو صنفاً مزدوج الاستخدام",
        }),
      });
    }
    if (!allowInactive.has(id) && usageCheck === "sellable" && !isSellableStockUsage(product.stockUsage)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر بيع ${context} «${name}»`,
          why: "تصنيف استخدام المكوّن المخزني لا يسمح بالبيع (مادة خام أو مستلزم تشغيل)",
          doThis: "استبدل المكوّن بصنف قابل للبيع أو حدّث تصنيف استخدامه",
        }),
      });
    }
    byId.set(id, {
      id,
      name,
      costPrice: String(variant.costPrice ?? "0"),
    });
  }
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `تعذّر العثور على ${context}`,
        why: `المعرّفات غير موجودة: ${missing.map((id) => `#${id}`).join("، ")}`,
        doThis: "حدّث الوصفة واختر مواد موجودة ثم أعد المحاولة",
      }),
    });
  }
  return byId;
}
