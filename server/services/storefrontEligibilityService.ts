import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { isSellableStockUsage, type StockUsage } from "@shared/stockUsage";
import {
  branchStock,
  categories,
  productPrices,
  productUnits,
  productVariants,
  products,
  reservationStock,
} from "../../drizzle/schema";

/**
 * عقد أهلية موحّد بين المتجر العلني ولوحة الإدارة.
 *
 * publishable: المنتج صالح للعرض حتى لو كان نافداً.
 * available: توجد وحدة بيع واحدة على الأقل يمكن تنفيذ طلبها من رصيد الفرع.
 */
export type StorefrontReadinessReason =
  | "PRODUCT_INACTIVE"
  | "PRODUCT_HIDDEN"
  | "NOT_SELLABLE_USAGE"
  | "CATEGORY_HIDDEN"
  | "NO_ACTIVE_VARIANT"
  | "NO_STORE_SALE_UNIT"
  | "NO_RETAIL_PRICE"
  | "INVALID_CONVERSION_FACTOR"
  | "NO_STOCK_ROW"
  | "NEGATIVE_STOCK"
  | "OUT_OF_STOCK"
  | "BELOW_SALE_UNIT_FACTOR";

export interface StorefrontEligibilityUnitInput {
  /** الخدمة تحتاج وحدةً وسعراً صالحين، لكنها لا تملك صف مخزون مادي. */
  isService?: boolean;
  /** المنتج المسموح بيعه بالطلب قبل التوريد يُتاح شراؤه حتى عند نفاد الرصيد الحالي. */
  allowBackorder?: boolean;
  isActive: boolean;
  isStoreSaleUnit: boolean;
  retailPrice: string | null;
  conversionFactor: string | number | null;
  /** null يعني أنه لا يوجد صف branchStock لهذا المتغيّر في فرع المتجر. */
  stockBase: number | null;
  /** ATP بعد طرح الحجز النشط. عند غيابه يبقى التوافق القديم: stockBase نفسه. */
  availableBase?: number | null;
}

export interface StorefrontEligibilityVariantInput {
  isActive: boolean;
  units: StorefrontEligibilityUnitInput[];
}

export interface StorefrontEligibilityProductInput {
  isActive: boolean;
  isService: boolean;
  allowBackorder?: boolean;
  showInStore: boolean;
  stockUsage?: StockUsage | null;
  /** المنتج بلا فئة صالح؛ أما الفئة المعطلة/المخفية فتغلق النشر والجاهزية. */
  categoryVisible?: boolean;
  variants: StorefrontEligibilityVariantInput[];
}

export interface StorefrontEligibilityResult {
  publishable: boolean;
  available: boolean;
  reasons: StorefrontReadinessReason[];
}

const uniqueReasons = (reasons: StorefrontReadinessReason[]): StorefrontReadinessReason[] =>
  Array.from(new Set(reasons));

function validFactor(value: string | number | null): number | null {
  const factor = Number(value);
  return Number.isFinite(factor) && factor > 0 ? factor : null;
}

/** تقييم وحدة مفردة؛ يُستعمل لشرح سبب جاهزية كل وحدة في لوحة الإدارة. */
export function evaluateStorefrontUnitEligibility(
  input: StorefrontEligibilityUnitInput,
): StorefrontEligibilityResult {
  const reasons: StorefrontReadinessReason[] = [];
  if (!input.isActive || !input.isStoreSaleUnit) reasons.push("NO_STORE_SALE_UNIT");
  if (input.retailPrice == null) reasons.push("NO_RETAIL_PRICE");
  const factor = validFactor(input.conversionFactor);
  if (factor == null) reasons.push("INVALID_CONVERSION_FACTOR");

  const publishable = reasons.length === 0;
  if (!publishable) return { publishable: false, available: false, reasons: uniqueReasons(reasons) };
  if (input.isService || input.allowBackorder) return { publishable: true, available: true, reasons: [] };

  const availableBase = input.availableBase ?? input.stockBase;
  if (input.stockBase == null) reasons.push("NO_STOCK_ROW");
  else if (input.stockBase < 0) reasons.push("NEGATIVE_STOCK");
  else if (availableBase == null || availableBase === 0) reasons.push("OUT_OF_STOCK");
  else if (availableBase < factor!) reasons.push("BELOW_SALE_UNIT_FACTOR");

  return {
    publishable: true,
    available: reasons.length === 0,
    reasons: uniqueReasons(reasons),
  };
}

/** تقييم منتج كامل: نجاح أي متغيّر/وحدة صالحة يكفي للنشر أو الشراء. */
export function evaluateStorefrontProductEligibility(
  input: StorefrontEligibilityProductInput,
): StorefrontEligibilityResult {
  const productReasons: StorefrontReadinessReason[] = [];
  if (!input.isActive) productReasons.push("PRODUCT_INACTIVE");
  if (!input.showInStore) productReasons.push("PRODUCT_HIDDEN");
  if (!input.isService && !isSellableStockUsage(input.stockUsage)) productReasons.push("NOT_SELLABLE_USAGE");
  if (input.categoryVisible === false) productReasons.push("CATEGORY_HIDDEN");
  if (productReasons.length) {
    return { publishable: false, available: false, reasons: productReasons };
  }

  const activeVariants = input.variants.filter((variant) => variant.isActive);
  if (!activeVariants.length) {
    return { publishable: false, available: false, reasons: ["NO_ACTIVE_VARIANT"] };
  }

  const saleUnits = activeVariants.flatMap((variant) =>
    variant.units.filter((unit) => unit.isActive && unit.isStoreSaleUnit),
  );
  if (!saleUnits.length) {
    return { publishable: false, available: false, reasons: ["NO_STORE_SALE_UNIT"] };
  }

  const pricedUnits = saleUnits.filter((unit) => unit.retailPrice != null);
  if (!pricedUnits.length) {
    return { publishable: false, available: false, reasons: ["NO_RETAIL_PRICE"] };
  }

  const validUnits = pricedUnits.filter((unit) => validFactor(unit.conversionFactor) != null);
  if (!validUnits.length) {
    return { publishable: false, available: false, reasons: ["INVALID_CONVERSION_FACTOR"] };
  }

  if (input.isService || input.allowBackorder) {
    return { publishable: true, available: true, reasons: [] };
  }

  const unitResults = validUnits.map(evaluateStorefrontUnitEligibility);
  if (unitResults.some((result) => result.available)) {
    return { publishable: true, available: true, reasons: [] };
  }

  return {
    publishable: true,
    available: false,
    reasons: uniqueReasons(unitResults.flatMap((result) => result.reasons)),
  };
}

/** شرط النشر الخادمي؛ لا يتضمن المخزون كي يستطيع availability=ALL إظهار النافد. */
export function storefrontPublishableCondition() {
  return and(
    eq(products.isActive, true),
    eq(products.showInStore, true),
    or(
      eq(products.isService, true),
      isNull(products.stockUsage),
      inArray(products.stockUsage, ["SALE_ONLY", "SALE_AND_MATERIAL"]),
    )!,
    or(
      isNull(products.categoryId),
      and(
        eq(categories.isActive, true),
        eq(categories.showInStore, true),
        or(
          isNull(categories.parentId),
          sql<boolean>`exists (
            select 1 from \`categories\` parent_cat
            where parent_cat.\`id\` = ${categories.parentId}
              and parent_cat.\`isActive\` = 1
              and parent_cat.\`showInStore\` = 1
          )`,
        )!,
      ),
    )!,
    eq(productVariants.isActive, true),
    eq(productUnits.isActive, true),
    eq(productUnits.isStoreSaleUnit, true),
    sql`${productPrices.price} is not null`,
    sql`${productUnits.conversionFactor} > 0`,
  )!;
}

/** المخزون بوحدة الأساس ويجب أن يغطي معامل وحدة البيع نفسها. */
export function storefrontAvailableCondition() {
  return or(
    eq(products.isService, true),
    eq(products.allowBackorder, true),
    sql<boolean>`GREATEST(0, COALESCE(${branchStock.quantity}, 0) - COALESCE(${reservationStock.reservedBase}, 0)) >= ${productUnits.conversionFactor}`,
  )!;
}
