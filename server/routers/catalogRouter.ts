import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { productRecipeChangeSchema } from "@shared/productRecipeSave";
import { asc, eq, sql } from "drizzle-orm";
import { categories, productVariants } from "../../drizzle/schema";
import { getDb } from "../db";
import {
  assignBarcode,
  checkBarcodesTaken,
  createProduct,
  deleteProduct,
  listActivePosPromotions,
  listByProductIds,
  listByUnitIds,
  getCategoryCostStats,
  getLastPurchaseCostForVariant,
  listForPos,
  listForPurchase,
  listForWarehouse,
  listLabelsByProductIds,
  listLabelsByUnitIds,
  listMaterialsForRecipe,
  listProductsAdmin,
  listStockByUnitIds,
  listUnitsForVariant,
  lookupByBarcode,
  lookupWarehouseByBarcode,
  setProductActive,
} from "../services/catalogService";
import { generateBarcodePdf, generateBarcodeBatchPdf } from "../services/barcodePdfService";
import {
  getProductForVariantEdit,
  updateProductWithVariants,
} from "../services/productEditService";
// م٦ (D5): حارسا حدّ العقد صارا مشتركَين في الخدمة كي يمرّ بهما مسارُ الاستعادة أيضاً.
import { verifyManagerApproval } from "./saleRouter";
import {
  assertCostChangeReasonOrThrow,
  assertVariantSanityOrThrow,
} from "../services/catalog/productUpdateGuards";
// م٦ (ق٨): سجلّ النسخ و«ما الذي تغيّر» والاستعادة.
import {
  getProductVersionDiff,
  listProductVersions,
  restoreProductVersion,
} from "../services/catalog/productVersioning";
import {
  addUnitBarcodeAlias,
  listLegacyBarcodeConflicts,
  listUnitBarcodes,
  listUnitBarcodesMany,
  removeUnitBarcodeAlias,
  resolveProductUnitId,
} from "../services/catalog/barcodeAliases";
import { findSimilarProductNames } from "../services/catalog/similarNames";
import {
  createCategory,
  deleteCategory,
  listCategoriesAdmin,
  mergeCategories,
  reassignProducts,
  updateCategory,
} from "../services/categoryService";
import { auditMetadataFromContext, logAudit } from "../services/auditService";
import { getProductUsage } from "../services/entityUsage";
import { getProductOpenCommitments } from "../services/catalog/openCommitments";
import {
  listTodayPriceChangedUnitIds,
  previewSplitBaseUnit,
  renameProductUnit,
  splitBaseUnit,
  supersedeSubUnit,
} from "../services/catalog/unitLifecycle";
import { trySyncActiveFullStocktakeScopes } from "../services/stocktakeService";
import { assertOperationAuthorized } from "../operationAuthorization";
import {
  canCrossBranches,
  canSeeCostForUser,
  productsManagerProcedure,
  productsPurchaseProcedure,
  productsReadProcedure,
  router,
} from "../trpc";
import { assertValidImageDataUrl } from "../lib/imageValidation";
import { barcodeString, optionalBarcodeString, barcodeStorageString, optionalBarcodeStorageString, nonNegMoneyString } from "../lib/schemas";
import { STOCK_USAGE_VALUES } from "@shared/stockUsage";
import type { UnitPricing } from "../../shared/priceSanity";
import {
  extractProductFactsFromImage,
  generateProductContentDraft,
} from "../services/productContentAiService";
import {
  applyContentDraft,
  decideProductContentDraft,
  listPendingContentDrafts,
  listProductContentDrafts,
  saveProductContentDraft,
} from "../services/productContentGovernanceService";
import {
  aiProductDraftSchema,
  productFactsSchema,
  productChannelContentSchema,
  validateAiProductDraft,
} from "../../shared/productContentAi";
import {
  CUSTOMIZATION_COPY_MAX_PRODUCTS,
  CUSTOMIZATION_TARGET_SEARCH_DEFAULT_LIMIT,
  CUSTOMIZATION_TARGET_SEARCH_MAX_LIMIT,
  copyProductCustomizationTemplate,
  getProductCustomizationTemplate,
  saveProductCustomizationTemplate,
  searchProductCustomizationTargets,
  setProductCustomizationTemplateActive,
} from "../services/productCustomizationService";

const tier = z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]).default("RETAIL");

// IDOR (تدقيق ٢/٧): posList/adminList/byBarcode كانت تثق بـbranchId العميل ⇒ أي مستخدم مصادَق
// يقرأ مخزون أي فرع بتمرير معرّفه. عزل مدير الفرع (قرار المالك ١٢/٨): غير العابر (كاشير/مخزن/مدير)
// يُقيَّد بفرعه المُسنَد؛ المالك/الأدمن وحدهما يعبُران. المنتجات/الأسعار مشتركة؛ المحجوب كمية مخزون الفرع.
function scopeBranch(
  ctx: { user: { role: string; isOwner?: boolean | null; branchId?: number | null } },
  requested: number,
): number {
  if (canCrossBranches(ctx.user)) return requested;
  // عزل صارم (تدقيق ١٧/٧): غير المرتفع بلا فرع مُسنَد كان يقرأ مخزون الفرع المطلوب من العميل ⇒ تسريب
  // كميات أي فرع عبر posList/adminList/byBarcode. نرفض بدل الوثوق بمدخل العميل (اتفاقية scopedBranch).
  if (ctx.user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا فرع مُسنَد لهذا المستخدم",
    });
  }
  return Number(ctx.user.branchId);
}

/**
 * حجب `costPriceBase` من صفوف نتائج POS (بحث/باركود/معرّفات) لغير المخوَّلين برؤية التكلفة.
 * التكلفة تُحمَل دائماً في الاستعلام كي تصل لشاشات المبيعات المتقدّمة (مدير/أدمن) عبر شريط
 * البحث الموحَّد؛ الحجب هنا في نقطة الخروج (نمط `redact.ts`) فلا تتسرّب عبر شبكة tRPC إلى
 * الكاشير. `canSeeCostForUser` يحترم القوالب والمنح الصريحة على السواء (`server/trpc.ts:190`).
 */
function redactPosCost<T extends { costPriceBase?: string | null }>(
  rows: T[],
  user: { role: string; permissionsOverride?: unknown },
): T[] {
  if (canSeeCostForUser(user)) return rows;
  return rows.map((r) => ({ ...r, costPriceBase: null }));
}
function redactPosCostOne<T extends { costPriceBase?: string | null }>(
  row: T | null,
  user: { role: string; permissionsOverride?: unknown },
): T | null {
  if (row == null) return row;
  if (canSeeCostForUser(user)) return row;
  return { ...row, costPriceBase: null };
}

const stockUsageSchema = z.enum(STOCK_USAGE_VALUES);

const priceSchema = z.object({
  priceTier: z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]),
  price: nonNegMoneyString,
});
const customizationOptionSchema = z.object({
  value: z.string().min(1).max(120),
  label: z.string().min(1).max(160),
  priceDelta: z.string().max(32).optional(),
});
const customizationDependencySchema = z.object({
  fieldKey: z.string().min(1).max(80),
  operator: z.enum(["equals", "notEquals"]),
  value: z.union([
    z.string().min(1).max(120),
    z.array(z.string().min(1).max(120)).min(1).max(50),
  ]),
});
const customizationFieldSchema = z.object({
  id: z.number().int().positive().optional(),
  fieldKey: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{1,79}$/),
  label: z.string().min(1).max(160),
  fieldType: z.enum(["TEXT", "TEXTAREA", "SELECT", "FILE", "NUMBER", "SWATCH"]),
  isRequired: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  maxLength: z.number().int().min(1).max(10_000).nullish(),
  options: z.array(customizationOptionSchema).max(100).optional(),
  dependency: customizationDependencySchema.nullish(),
  priceDelta: z.string().max(32).optional(),
  isActive: z.boolean().optional(),
});
const customizationTemplateSchema = z.object({
  productId: z.number().int().positive(),
  expectedTemplateId: z.number().int().positive().nullable(),
  kind: z.enum(["PRINT", "GIFT", "GENERAL"]),
  title: z.string().min(1).max(160),
  description: z.string().max(2000).nullish(),
  isActive: z.boolean().optional(),
  fields: z.array(customizationFieldSchema).max(50),
});
const copyCustomizationTemplateSchema = z.discriminatedUnion("scope", [
  z.object({
    sourceProductId: z.number().int().positive(),
    sourceTemplate: customizationTemplateSchema.optional(),
    scope: z.literal("PRODUCTS"),
    productIds: z.array(z.number().int().positive()).min(1).max(CUSTOMIZATION_COPY_MAX_PRODUCTS),
    overwriteExisting: z.boolean().default(false),
  }),
  z.object({
    sourceProductId: z.number().int().positive(),
    sourceTemplate: customizationTemplateSchema.optional(),
    scope: z.literal("CATEGORY"),
    categoryId: z.number().int().positive(),
    expectedMatched: z.number().int().min(0),
    expectedExisting: z.number().int().min(0),
    overwriteExisting: z.boolean().default(false),
  }),
]);
// (٤/٩) الباركود يُطبَّع على حدّ الـAPI (`barcodeString`/`optionalBarcodeString`): كان `z.string()` عارياً
// فيُحفَظ «10095 » بمسافته ثم لا يُمسَح أبداً — المطابقة مساواةٌ SQL خامّة.
const barcodeAliasSchema = z.object({
  barcode: barcodeStorageString,
  note: z.string().max(255).optional().nullable(),
});
const unitSchema = z.object({
  unitName: z.string().min(1),
  conversionFactor: z.string(),
  barcode: optionalBarcodeStorageString,
  isBaseUnit: z.boolean().optional(),
  isStoreSaleUnit: z.boolean().optional(),
  prices: z.array(priceSchema).optional(),
  // باركودات بديلة تُضاف مع إنشاء الوحدة — نفس السلعة/التكلفة/السعر/المخزون، عدّة باركودات.
  barcodeAliases: z.array(barcodeAliasSchema).max(20).optional(),
});
const variantSchema = z.object({
  sku: z.string().min(1),
  variantKind: z.enum(["VARIANT", "ALTERNATIVE"]).optional(),
  variantName: z.string().optional(),
  color: z.string().optional(),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "لون غير صالح")
    .nullish(),
  size: z.string().optional(),
  costPrice: nonNegMoneyString,
  minStock: z.number().int().min(0).max(1_000_000).optional(),
  openingStock: z.number().int().min(0).optional(),
  // product-variants: نقطة إعادة الطلب + الظهور المستقل لكل متغيّر (الأعمدة موجودة في المخطّط).
  reorderPoint: z.number().int().min(0).max(1_000_000).optional(),
  isActive: z.boolean().optional(),
  // product-variants: رصيد افتتاحي مستقل لكل فرع (يحلّ محلّ openingStock أحاديّ الفرع حين يُمرَّر).
  openingStockByBranch: z
    .array(
      z.object({
        branchId: z.number().int().positive(),
        qty: z.number().int().min(0).max(100_000_000),
      }),
    )
    .optional(),
  // توافق قديم فقط: الخدمة ترفض قيمةً جديدة؛ الصور تُنشَر عبر Product Studio/R2.
  image: z.string().max(5_000_000).optional(),
  units: z.array(unitSchema).min(1),
});

// product-variants: تعديل منتج بنموذج المتغيّرات (قالب وحدات مشترك + باركود لكل متغيّر بالاسم).
const updateUnitTemplateSchema = z.object({
  unitName: z.string().min(1),
  conversionFactor: z.string(),
  isBaseUnit: z.boolean(),
  isStoreSaleUnit: z.boolean().optional(),
  prices: z.array(priceSchema),
});
const editVariantSchema = z.object({
  id: z.number().int().positive().optional(),
  sku: z.string().min(1),
  // م٣ (هوية البدائل): نوع المتغيّر واسمه — البديل يلزمه اسمٌ وباركود (تُفرَض في الخدمة).
  variantKind: z.enum(["VARIANT", "ALTERNATIVE"]).optional(),
  variantName: z.string().max(255).nullish(),
  color: z.string().nullish(),
  // بنك الألوان: لون العرض الحقيقي «#RRGGBB» (اختيار صريح؛ إن غاب يُستنتَج من الاسم).
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "لون غير صالح")
    .nullish(),
  size: z.string().nullish(),
  costPrice: nonNegMoneyString.optional(),
  // priceSanity L1.7: سبب تغيير التكلفة (يُفرَض إن الشذوذ blocker/catastrophic خادمياً).
  costChangeReason: z.string().max(500).nullish(),
  baseRetail: z.union([z.literal(""), nonNegMoneyString]).optional(),
  minStock: z.number().int().min(0).max(1_000_000).optional(),
  reorderPoint: z.number().int().min(0).max(1_000_000).optional(),
  isActive: z.boolean().optional(),
  // صورة اللون: string مطابق للمخزَّن ⇒ بلا تغيير، null/"" ⇒ إزالة، وقيمة جديدة ⇒ رفض.
  image: z.string().max(5_000_000).nullish(),
  unitBarcodes: z.record(z.string(), z.string()),
  // توسعة بدائل الباركود من شاشة التعديل (٣/٨): بمفتاح اسم الوحدة، القائمة الكاملة المرغوبة لكل
  // وحدة — تُوفَّق بعد نجاح الحفظ الرئيسي (انظر reconcileEditBarcodeAliases). اختياري تماماً؛
  // غيابه = لا مسّ للبدائل القائمة (توافق عكسي كامل مع الحمولة الحالية).
  barcodeAliases: z
    .record(z.string(), z.array(barcodeAliasSchema).max(20))
    .optional(),
});

// توافق حمولة الإنشاء القديمة: url يبقى في العقد لإرجاع خطأ واضح، لكن الخدمة ترفض النشر المباشر.
const imageSchema = z.object({
  // v3-add-screens(100%): TEXT في DB ⇒ نسمح بـdata URLs الكبيرة (5MB كحد عملي).
  url: z.string().min(1).max(5_000_000),
  isPrimary: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

// صور التعديل: id مملوك ⇒ metadata/إزالة؛ url جديد أو مستبدَل ترفضه الخدمة لصالح Product Studio.
const editImageSchema = z.object({
  id: z.number().int().positive().optional(),
  url: z.string().min(1).max(5_000_000).nullish(),
  isPrimary: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

/*
 * حرّاس عقلانية التكلفة/السعر (`assertVariantSanityOrThrow`) وحارسُ سبب تغيير التكلفة
 * (`assertCostChangeReasonOrThrow`, priceSanity L1.7) كانا هنا؛ نُقلا حرفياً إلى
 * `services/catalog/productUpdateGuards.ts` (م٦ — D5) كي يمرّ بهما مسارُ الاستعادة كما يمرّ بهما
 * التعديل من هذا الراوتر. الاستعمال هنا لم يتغيّر.
 */

/**
 * توفيق بدائل الباركود (productUnitBarcodes) بعد نجاح `updateProductWithVariants` — عمداً
 * **خارج** معاملة الخدمة نفسها: `productEditService.ts` مملوكٌ لجلسةٍ أخرى تعمل عليه اليوم (لا
 * يجوز لمسه)، والدوال المستوردة أعلاه (add/removeUnitBarcodeAlias) مستقلّة الذرّية أصلاً — نفس
 * ما تستعمله `addUnitBarcodeAlias`/`removeUnitBarcodeAlias` كإجراءين منفصلين قائمين في هذا
 * الراوتر. المطابقة بـsku (فريد داخل المنتج — `assertEditUniqueness` في الخدمة يضمنه) لا بـid
 * الوارد في الحمولة، كي تعمل مع متغيّرٍ جديدٍ أُضيف في نفس الحفظة (لا id معروف مسبقاً له).
 * الأخطاء (باركود متعارض إلخ) تُجمَع كتحذيراتٍ لا تُفشل الحفظ الرئيسي الذي نجح فعلاً.
 */
export const catalogRouter = router({
  posList: productsReadProcedure
    // بند 12ب (٧/٧): customerId اختياري — عميل بسعر تعاقدي نشط يرى سعره بدل سعر الفئة (isContractPrice).
    // includeAllServices (١٢/٨/٢٦): شاشة فاتورة البيع المتقدّمة تحتاج كل خدمات الطباعة (بلا شرط
    // showInReception). createSale يتعامل مع الخدمة بتوسيع وصفتها لخصم المواد وحساب COGS.
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        query: z.string().optional(),
        limit: z.number().int().positive().max(1000).default(200),
        includeReceptionServices: z.boolean().optional(),
        includeAllServices: z.boolean().optional(),
        includeAdvancedSaleServices: z.boolean().optional(),
        includeQuotationServices: z.boolean().optional(),
        customerId: z.number().int().positive().nullish(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listForPos(
        scopeBranch(ctx, input.branchId),
        input.tier,
        input.query,
        input.limit,
        {
          includeReceptionServices: input.includeReceptionServices,
          includeAllServices: input.includeAllServices,
          includeAdvancedSaleServices: input.includeAdvancedSaleServices,
          includeQuotationServices: input.includeQuotationServices,
          customerId: input.customerId ?? undefined,
        },
      );
      return redactPosCost(rows, ctx.user);
    }),

  activePromotions: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
      }),
    )
    .query(async ({ input, ctx }) => {
      return listActivePosPromotions(scopeBranch(ctx, input.branchId), input.tier);
    }),

  // تحديث خفيف وموثوق للرصيد داخل السلال المفتوحة/المستعادة. يعيد الفرع الفعلي بعد العزل
  // حتى لا تعرض الواجهة اسم فرعٍ بينما الخادم قرأ فرع حساب المستخدم.
  stockByUnitIds: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        productUnitIds: z.array(z.number().int().positive()).max(500),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopeBranch(ctx, input.branchId);
      return {
        branchId,
        rows: await listStockByUnitIds(input.productUnitIds, branchId),
      };
    }),

  // شاشة الملصقات (١٦/٧): إعادة تسعير قائمة الطباعة عند تبديل فئة السعر — استعلامٌ واحد
  // على نفس خطّ الكاشير (فئة/تعاقديّ/بكج/عروض) ⇒ سعر الملصق = سعر الكاشير دائماً.
  byUnitIds: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        productUnitIds: z.array(z.number().int().positive()).max(500),
        customerId: z.number().int().positive().nullish(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listByUnitIds(
        input.productUnitIds,
        scopeBranch(ctx, input.branchId),
        input.tier,
        input.customerId,
      );
      return redactPosCost(rows, ctx.user);
    }),

  // شاشة الملصقات: «أضِف كلّ ألوان/وحدات المنتج» — كلّ صفوف (متغيّر × وحدة) لمنتجٍ واحد.
  byProductIds: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        productIds: z.array(z.number().int().positive()).max(50),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listByProductIds(
        input.productIds,
        scopeBranch(ctx, input.branchId),
        input.tier,
      );
      return redactPosCost(rows, ctx.user);
    }),

  // قراءات المخزن والملصقات ودفتر الصنف — مفصولة عن بحث الكاشير لتشمل الخام ومستلزمات التشغيل.
  warehouseList: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        query: z.string().optional(),
        variantId: z.number().int().positive().optional(),
        limit: z.number().int().positive().max(1000).default(200),
        includeBundles: z.boolean().optional(),
        includeServices: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listForWarehouse(
        scopeBranch(ctx, input.branchId),
        input.tier,
        input.query,
        input.limit,
        {
          includeBundles: input.includeBundles,
          includeServices: input.includeServices,
          variantId: input.variantId,
        },
      );
      return redactPosCost(rows, ctx.user);
    }),

  warehouseByBarcode: productsReadProcedure
    .input(
      z.object({
        barcode: barcodeString,
        branchId: z.number().int().positive(),
        tier,
        includeBundles: z.boolean().optional(),
        includeServices: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const row = await lookupWarehouseByBarcode(
        input.barcode,
        scopeBranch(ctx, input.branchId),
        input.tier,
        { includeBundles: input.includeBundles, includeServices: input.includeServices },
      );
      return redactPosCostOne(row, ctx.user);
    }),

  labelsByUnitIds: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        productUnitIds: z.array(z.number().int().positive()).max(500),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listLabelsByUnitIds(
        input.productUnitIds,
        scopeBranch(ctx, input.branchId),
        input.tier,
      );
      return redactPosCost(rows, ctx.user);
    }),

  labelsByProductIds: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        tier,
        productIds: z.array(z.number().int().positive()).max(50),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listLabelsByProductIds(
        input.productIds,
        scopeBranch(ctx, input.branchId),
        input.tier,
      );
      return redactPosCost(rows, ctx.user);
    }),

  // قائمة إدارة المنتجات: LEFT JOIN يُظهر حتى المنتجات الناقصة (بلا متغيّرات/وحدات) +
  // تقسيم صفحات خادمي. protectedProcedure لأن /products متاحة لكل الأدوار والمخرَج بلا تكلفة.
  adminList: productsReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        q: z.string().optional(),
        includeInactive: z.boolean().default(false),
        // فلترة بالفئة: رقم = فئة محدّدة، 0 = «بلا فئة» (categoryId NULL)، غياب = الكل.
        categoryId: z.number().int().min(0).optional(),
        // ٢٤/٨ — إكمال شريحة PR #755/#757: فلتر رؤية شبكة كاشير الطباعة.
        showInPrintPos: z.boolean().optional(),
        showInQuotations: z.boolean().optional(),
        showInAdvancedSales: z.boolean().optional(),
        stockUsage: stockUsageSchema.optional(),
        imageFilter: z.enum(["HAS_IMAGE", "NO_IMAGE", "VARIANT_NO_IMAGE"]).optional(),
        limit: z.number().int().positive().max(500).default(50),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(({ input, ctx }) =>
      listProductsAdmin(
        { ...input, branchId: scopeBranch(ctx, input.branchId) },
        // قرار المالك: هذان الحقلان لهذه القائمة حصراً للمالك (admin) ومدير الفرع.
        // لا نعتمد على إخفاء الواجهة؛ الخدمة تعيد null لكل دور آخر.
        {
          includeSensitivePrices: canSeeCostForUser(ctx.user),
        },
      ),
    ),

  // تفعيل/تعطيل منتج — مدير فأعلى (يغيّر ما يراه الكاشير في البيع).
  setProductActive: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        isActive: z.boolean(),
        reason: z.string().max(500).nullish(),
        requireReason: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const cleanReason = input.reason?.trim() || null;
      const res = await setProductActive(
        input.productId,
        input.isActive,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
        },
        {
          reason: cleanReason,
          requireReasonOnDeactivate: Boolean(input.requireReason),
        },
      );
      await logAudit(ctx, {
        action: input.isActive ? "product.activate" : "product.deactivate",
        entityType: "product",
        entityId: input.productId,
        newValue: {
          isActive: input.isActive,
          ...(cleanReason ? { reason: cleanReason } : {}),
        },
      });
      return res;
    }),

  // ملخّص ارتباطات المنتج (نشاط + سبب منع الحذف النهائي إن وُجد ارتباط).
  usage: productsReadProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ input }) => getProductUsage(input.productId)),

  openCommitments: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ input }) => getProductOpenCommitments(input.productId)),

  // حذف نهائي — للمنتج «النظيف» فقط (يُمنع مع رسالة عربية تسرد الارتباطات إن وُجدت). مدير فأعلى —
  // نفس مستوى setProductActive (تغيير جذري في الكتالوج).
  delete: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await deleteProduct(input.productId);
      await logAudit(ctx, {
        action: "product.delete",
        entityType: "product",
        entityId: input.productId,
      });
      return res;
    }),

  byBarcode: productsReadProcedure
    .input(
      z.object({
        barcode: barcodeString,
        branchId: z.number().int().positive(),
        tier,
        customerId: z.number().int().positive().nullish(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const row = await lookupByBarcode(
        input.barcode,
        scopeBranch(ctx, input.branchId),
        input.tier,
        input.customerId ?? undefined,
      );
      return redactPosCostOne(row, ctx.user);
    }),

  variantUnits: productsReadProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        tier,
        customerId: z.number().int().positive().nullish(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listUnitsForVariant(
        input.variantId,
        scopeBranch(ctx, input.branchId),
        input.tier,
        input.customerId ?? undefined,
      );
      return redactPosCost(rows, ctx.user);
    }),

  // product-variants: تحقّق مسبق من تكرار الباركود قبل الحفظ — `productUnits.barcode` فريد (UNIQUE)
  // فالحفظ يفشل عند التكرار؛ هذا يُظهر تحذيراً لحظياً بأي منتج يحجز الباركود (بدل رحلة حفظ فاشلة).
  // مدير فأعلى (شاشة الإضافة/التعديل manager) ولا يكشف تكلفة.
  checkBarcodes: productsManagerProcedure
    .input(z.object({ codes: z.array(z.string().min(1)).max(2000) }))
    .query(({ input }) => checkBarcodesTaken(input.codes)),

  // توليد PDF الباركود المتجهي عالي الدقة (300+ DPI) لملصقات المنتجات وعلب التصنيع
  generateBarcodePdf: productsReadProcedure
    .input(
      z.object({
        barcode: z.string().min(1, "رمز الباركود مطلوب"),
        productName: z.string().optional().nullable(),
        unitName: z.string().optional().nullable(),
        retailPrice: z.union([z.string(), z.number()]).optional().nullable(),
        brand: z.string().optional().nullable(),
        modelName: z.string().optional().nullable(),
        sku: z.string().optional().nullable(),
        showName: z.boolean().optional(),
        showPrice: z.boolean().optional(),
        preset: z.enum(["50x30", "50x25", "60x40", "artwork", "a4"]).optional(),
        widthMm: z.number().min(10).max(300).optional(),
        heightMm: z.number().min(10).max(300).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const result = await generateBarcodePdf(input);
      return {
        base64: result.base64,
        filename: result.filename,
      };
    }),

  // توليد PDF متّجهي عالي الدقة لدفعة ملصقات (Batch) لقائمة طباعة الملصقات
  generateBarcodeBatchPdf: productsReadProcedure
    .input(
      z.object({
        items: z
          .array(
            z.object({
              barcode: z.string().min(1, "رمز الباركود مطلوب"),
              productName: z.string().optional().nullable(),
              unitName: z.string().optional().nullable(),
              retailPrice: z.union([z.string(), z.number()]).optional().nullable(),
              brand: z.string().optional().nullable(),
              modelName: z.string().optional().nullable(),
              sku: z.string().optional().nullable(),
              showName: z.boolean().optional(),
              showPrice: z.boolean().optional(),
              count: z.number().int().min(1).max(500),
            }),
          )
          .min(1, "يجب تحديد ملصق واحد على الأقل")
          .max(500),
        layout: z.enum(["individual_pages", "a4_grid"]).optional(),
        widthMm: z.number().min(10).max(300).optional(),
        heightMm: z.number().min(10).max(300).optional(),
        showName: z.boolean().optional(),
        showPrice: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const result = await generateBarcodeBatchPdf(input);
      return {
        base64: result.base64,
        filename: result.filename,
        totalLabels: result.totalLabels,
      };
    }),

  // product-content-ai: يولّد مسودة محتوى فقط من حقائق مرسلة ومتحقق منها؛ لا يكتب المنتجات مباشرة.
  // productId اختياريّ (وضع التعديل): الخدمة تحمّل صور المنتج المعتمَدة بنفسها وتُغذّي Gemini vision.
  // ⛔ العميل لا يمرّر معرّفات صور — الخدمة تختار من DB بشرط APPROVED (منعُ تسريبٍ لصورةٍ لم تُعتمَد).
  generateContentDraft: productsManagerProcedure
    .input(
      z.object({
        facts: productFactsSchema,
        forceRefresh: z.boolean().optional(),
        productId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      generateProductContentDraft(input.facts, {
        forceRefresh: input.forceRefresh,
        productId: input.productId,
        actor: { userId: ctx.user.id, branchId: ctx.user.branchId ?? null },
      }),
    ),

  validateContentDraft: productsManagerProcedure
    .input(z.object({ facts: productFactsSchema, draft: aiProductDraftSchema }))
    .mutation(({ input }) => validateAiProductDraft(input.draft, input.facts)),

  // م٣ — تدفّق «صورة أوّلاً»: يستقبل صورة (base64) ويُرجع حقائق مقترحة تُملأ على النموذج
  // بعد مراجعة الموظّف. لا يُنشئ منتجاً؛ لا يمسّ DB. الحدود: base64 يقارب 1.2MB (يوازي
  // 900KB بايتات) — نتحقّق من الحجم في الخدمة نفسها ⇒ سقفٌ واحد لا يُغَشّ من الواجهة.
  extractFactsFromImage: productsManagerProcedure
    .input(
      z
        .object({
          imageBase64: z.string().min(64).max(1_400_000),
          mime: z.enum([
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "image/avif",
          ]),
          contextName: z.string().trim().max(160).nullable().optional(),
        })
        .strict(),
    )
    .mutation(async ({ input, ctx }) =>
      extractProductFactsFromImage(input, {
        actor: { userId: ctx.user.id, branchId: ctx.user.branchId ?? null },
      }),
    ),

  saveContentDraft: productsManagerProcedure
    .input(z.object({
      productId: z.number().int().positive(),
      sourceFacts: z.record(z.string(), z.unknown()),
      sourceFactsHash: z.string().regex(/^[a-f0-9]{64}$/i),
      content: productChannelContentSchema,
      validation: z.object({
        ok: z.boolean(),
        blockers: z.array(z.string().max(500)).max(100),
        warnings: z.array(z.string().max(500)).max(100),
      }).strict(),
      promptVersion: z.string().trim().min(1).max(40),
      model: z.string().trim().min(1).max(120),
    }).strict())
    .mutation(({ input, ctx }) => saveProductContentDraft(input, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? null,
    })),

  listContentDrafts: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive(), limit: z.number().int().positive().max(100).optional() }).strict())
    .query(({ input }) => listProductContentDrafts(input.productId, input.limit)),

  // هجين — طابور المسودّات المولَّدة تلقائياً بعد اعتماد صور الاستوديو. المدير يفتحه في شاشةٍ
  // موحّدة يعتمد فيها العشرات دفعةً بدل الدوران على كل منتج.
  listPendingContentDrafts: productsManagerProcedure
    .input(z.object({ limit: z.number().int().positive().max(500).optional() }).strict())
    .query(({ input }) => listPendingContentDrafts(input.limit)),

  // هجين — التطبيق الذرّيّ لمسودّةٍ (اعتماد + كتابة على أعمدة المنتج + تعليم APPLIED).
  applyContentDraft: productsManagerProcedure
    .input(z.object({ draftId: z.number().int().positive() }).strict())
    .mutation(({ input, ctx }) =>
      applyContentDraft(input.draftId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? null,
      }),
    ),

  decideContentDraft: productsManagerProcedure
    .input(z.object({
      draftId: z.number().int().positive(),
      decision: z.enum(["APPROVED", "REJECTED"]),
      note: z.string().trim().max(1000).nullable().optional(),
    }).strict())
    .mutation(({ input, ctx }) => decideProductContentDraft(input.draftId, input.decision, input.note ?? null, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? null,
    })),

  // name-assistant: مشابهات اسم حيّة أثناء إضافة/تعديل منتج — تمنع ازدواج الكتالوج عند المصدر
  // (٩٤٠٠+ صنف مستورد بأسماء غير منضبطة). نفس بوّابة الشاشة (مدير فأعلى)، لا تكشف تكلفة.
  similarNames: productsManagerProcedure
    .input(
      z.object({
        name: z.string().min(2).max(255),
        excludeProductId: z.number().int().positive().optional(),
        limit: z.number().int().positive().max(20).default(8),
      }),
    )
    .query(({ input }) =>
      findSimilarProductNames(input.name, {
        excludeProductId: input.excludeProductId,
        limit: input.limit,
      }),
    ),

  // Purchase-side product search: carries COST (not a sell price). أدوار الشراء (مدير/أمين
  // مخزن/مسؤول مشتريات) — تحتاجه لإضافة سطور أمر الشراء الذي تُخوَّل إنشاءه؛ محصور بها فلا
  // تتسرّب التكلفة للكاشير/المندوب.
  forPurchase: productsPurchaseProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        query: z.string().optional(),
        limit: z.number().int().positive().max(500).default(50),
        unitIds: z.array(z.number().int().positive()).max(500).optional(),
        materialOnly: z.boolean().optional(),
        stockExpenseOnly: z.boolean().optional(),
        excludeOperatingSupply: z.boolean().optional(),
      }),
    )
    .query(({ input, ctx }) =>
      listForPurchase(
        scopeBranch(ctx, input.branchId),
        input.query,
        input.limit,
        {
          unitIds: input.unitIds,
          materialOnly: input.materialOnly,
          stockExpenseOnly: input.stockExpenseOnly,
          excludeOperatingSupply: input.excludeOperatingSupply,
        },
      ),
    ),

  createProduct: productsManagerProcedure
    .input(
      z.object({
        // v3-add-screens: نسمح بـname قديم أو أجزاء جديدة. الخدمة تركّب الاسم النهائي.
        name: z.string().max(255).optional(),
        productType: z.string().max(80).nullish(),
        brand: z.string().max(80).nullish(),
        modelName: z.string().max(80).nullish(),
        description: z.string().nullish(),
        internalName: z.string().max(255).nullish(),
        storeTitle: z.string().max(255).nullish(),
        seoTitle: z.string().max(255).nullish(),
        shortTitle: z.string().max(160).nullish(),
        posLabel: z.string().max(120).nullish(),
        invoiceLabel: z.string().max(255).nullish(),
        marketingCopy: z.string().max(10_000).nullish(),
        categoryId: z.number().int().positive().optional(),
        isCustomizable: z.boolean().optional(),
        // print-catalog: بَند خِدمي (لا مخزون) + توجيهه لنقطة بيع الطباعة + وصفة موادّه الخام.
        isService: z.boolean().optional(),
        allowZeroMaterialsWorkOrder: z.boolean().optional(),
        printService: z.boolean().optional(),
        showInReception: z.boolean().optional(),
        // م٦ (تناظر الإنشاء/التعديل): حقول توجيه العرض والرؤية والتوصيات
        showInPrintPos: z.boolean().optional(),
        showInQuotations: z.boolean().optional(),
        showInAdvancedSales: z.boolean().optional(),
        allowAutoCartRecommendations: z.boolean().optional(),
        isActive: z.boolean().optional(),
        stockUsage: stockUsageSchema.nullish(),
        rawMaterial: z.boolean().optional(),
        showInStore: z.boolean().optional(),
        requireRetailReady: z.boolean().optional(),
        clientRequestId: z.string().trim().min(1).max(128).optional(),
        recipe: z
          .array(
            z.object({
              inputVariantId: z.number().int().positive(),
              qtyPerOutputBase: z.string(),
            }),
          )
          .max(50)
          .optional(),
        // «يُباع بالطلب» (0318): صنفٌ مخزنيّ يُسمح ببيعه قبل توريده — يُغذَّى بشراءٍ من مورّد
        // أو إنتاجٍ داخليّ بوصفته. الحارس الدلاليّ (لا خدمة/بكج/أمانة) في `createProduct`.
        allowBackorder: z.boolean().optional(),
        // bundles (٧/٧/٢٦): منتج مركّب (بكج). عند true يجب variants.length=1 + وحدة أساس واحدة + bundleComponents ≥1.
        isBundle: z.boolean().optional(),
        bundleComponents: z
          .array(
            z.object({
              componentVariantId: z.number().int().positive(),
              componentBaseQuantity: z.number().int().positive(),
              componentUnitId: z.number().int().positive().nullish(),
              sortOrder: z.number().int().min(0).max(999).optional(),
              notes: z.string().max(500).nullish(),
            }),
          )
          .max(50)
          .optional(),
        // بضاعة الأمانة (٢٠/٧): وسم المنتج + مودِعه (الحصة في variants[].costPrice). التحقّق خادمياً.
        isConsignment: z.boolean().optional(),
        consignorId: z.number().int().positive().nullish(),
        variants: z.array(variantSchema).min(1),
        images: z.array(imageSchema).max(10).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      for (const v of input.variants)
        assertValidImageDataUrl(v.image, 2_000_000, true);
      for (const img of input.images ?? [])
        assertValidImageDataUrl(img.url, 2_000_000, true);
      // priceSanity (٣٠/٧): كل متغيّر يمرّ بحرّاس التكلفة/السعر/المعامل — يمنع القيم الفلكية (تكلفة
      // > سعر البيع بـ٥×) خادمياً حتى لو تجاوزها العميل. البكج/الأمانة لا يُستثنيان (نفس البوّابة).
      for (const v of input.variants) {
        const pricings: UnitPricing[] = v.units.map((u) => ({
          unitName: u.unitName,
          conversionFactor: u.isBaseUnit ? "1" : u.conversionFactor,
          isBaseUnit: !!u.isBaseUnit,
          retail:
            u.prices?.find((p) => p.priceTier === "RETAIL")?.price ?? null,
          wholesale:
            u.prices?.find((p) => p.priceTier === "WHOLESALE")?.price ?? null,
          government:
            u.prices?.find((p) => p.priceTier === "GOVERNMENT")?.price ?? null,
        }));
        assertVariantSanityOrThrow(v.color || v.sku, v.costPrice, pricings, {
          redactCost: !canSeeCostForUser(ctx.user),
        });
      }
      const res = await createProduct(
        { ...input, name: input.name ?? "" },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
          permissionsOverride: (ctx.user.permissionsOverride ?? null) as any,
        },
        { audit: auditMetadataFromContext(ctx) },
      );
      // الجرد الشامل الحي: ألحق الصنف الجديد بأي جلسة FULL ما زالت قيد العد مع كشف التعليق إن تعذّر.
      const syncRes = await trySyncActiveFullStocktakeScopes();
      return { ...res, ...syncRes };
    }),

  // print-catalog: مواد خام لمنتقي وصفة الخدمة (يكشف الكلفة ⇒ مدير فأعلى).
  materialsForRecipe: productsManagerProcedure
    .input(
      z.object({
        query: z.string().optional(),
        limit: z.number().int().positive().max(200).default(100),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listMaterialsForRecipe(input.query, input.limit);
      return canSeeCostForUser(ctx.user)
        ? rows
        : rows.map((r) => ({ ...r, costPrice: null }));
    }),

  /** قالب التخصيص المنظم لصفحة إدارة المنتج — يقرأه المدير فقط. */
  customizationTemplate: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ input }) => getProductCustomizationTemplate(input.productId)),

  /** حفظ قالب التخصيص وحقوله وتبعياته بشكل ذري. */
  saveCustomizationTemplate: productsManagerProcedure
    .input(customizationTemplateSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await saveProductCustomizationTemplate(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "product.customizationTemplate.save",
        entityType: "productCustomizationTemplate",
        entityId: result.id,
        newValue: {
          productId: input.productId,
          kind: input.kind,
          fieldCount: input.fields.length,
        },
      });
      return result;
    }),

  /** بحث مبسّط لاختيار المنتجات أو معاينة حجم الفئة قبل نسخ قالب التخصيص. */
  searchCustomizationTargets: productsManagerProcedure
    .input(z.object({
      q: z.string().max(120).optional(),
      categoryId: z.number().int().positive().nullish(),
      excludeProductId: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(CUSTOMIZATION_TARGET_SEARCH_MAX_LIMIT).default(CUSTOMIZATION_TARGET_SEARCH_DEFAULT_LIMIT),
    }))
    .query(({ input }) => searchProductCustomizationTargets(input)),

  /** ينسخ القالب المحفوظ إلى منتجات مختارة أو فئة كاملة مع حماية القوالب الموجودة افتراضياً. */
  copyCustomizationTemplate: productsManagerProcedure
    .input(copyCustomizationTemplateSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await copyProductCustomizationTemplate(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "product.customizationTemplate.copy",
        entityType: "productCustomizationTemplate",
        entityId: input.sourceProductId,
        newValue: {
          scope: input.scope,
          categoryId: input.scope === "CATEGORY" ? input.categoryId : null,
          requestedProductIds: input.scope === "PRODUCTS" ? input.productIds : null,
          overwriteExisting: input.overwriteExisting,
          matched: result.matched,
          copied: result.copied,
          skipped: result.skipped,
        },
      });
      return result;
    }),

  /** إيقاف/تفعيل قالب التخصيص دون حذف تاريخه. */
  setCustomizationTemplateActive: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        expectedTemplateId: z.number().int().positive(),
        isActive: z.boolean(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const result = await setProductCustomizationTemplateActive(
        input.productId,
        input.isActive,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
        },
        input.expectedTemplateId,
      );
      await logAudit(ctx, {
        action: input.isActive
          ? "product.customizationTemplate.activate"
          : "product.customizationTemplate.deactivate",
        entityType: "productCustomizationTemplate",
        entityId: input.productId,
        newValue: { isActive: input.isActive },
      });
      return result;
    }),

  // product-variants: قراءة منتج بكامل متغيّراته للتعديل (يكشف costPrice ⇒ مدير فأعلى).
  getForVariantEdit: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const doc = await getProductForVariantEdit(input.productId);
      if (!doc || canSeeCostForUser(ctx.user)) return doc;
      return {
        ...doc,
        consignorId: null,
        consignorName: null,
        variants: doc.variants.map((v) => ({ ...v, costPrice: "" })),
      };
    }),

  // product-variants: تعديل منتج بنموذج المتغيّرات (تحديث/إضافة/تعطيل) ⇒ مدير فأعلى.
  updateProductVariants: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        name: z.string().max(255).nullish(),
        productType: z.string().max(80).nullish(),
        brand: z.string().max(80).nullish(),
        modelName: z.string().max(80).nullish(),
        description: z.string().nullish(),
        internalName: z.string().max(255).nullish(),
        storeTitle: z.string().max(255).nullish(),
        seoTitle: z.string().max(255).nullish(),
        shortTitle: z.string().max(160).nullish(),
        posLabel: z.string().max(120).nullish(),
        invoiceLabel: z.string().max(255).nullish(),
        marketingCopy: z.string().max(10_000).nullish(),
        categoryId: z.number().int().positive().nullish(),
        isCustomizable: z.boolean().optional(),
        allowAutoCartRecommendations: z.boolean().optional(),
        isActive: z.boolean().optional(),
        stockUsage: stockUsageSchema.nullish(),
        showInStore: z.boolean().optional(),
        // ٢٤/٨ — متابعةُ PR #755 (هجرة 0262): تحرير التوجيه بعد الإنشاء.
        // اختياريّان بلا افتراض ⇒ غيابُهما يُبقي القيمة الحالية بلا مسّ (نمط PATCH).
        showInReception: z.boolean().optional(),
        showInPrintPos: z.boolean().optional(),
        showInQuotations: z.boolean().optional(),
        showInAdvancedSales: z.boolean().optional(),
        // (٣١/٨) تصحيحُ التصنيف بعد الإنشاء. الحقل كان **غائباً عن هذا المدخل** بينما شاشة
        // `ProductEdit` تعرض تبديل «خِدمة (بلا مَخزون)» وترسله فعلاً ⇒ يُسقطه zod بصمتٍ
        // (الافتراض `strip`)، فالتبديل يبدو عاملاً ولا يفعل شيئاً — «الشاشة تكذب» بعينها.
        // وكان أثرُه أنّ خطأ تصنيفٍ واحداً عند الإنشاء يقفل الصنف إلى الأبد بلا مخرج.
        // الحارس (رصيدٌ صفريّ) في `updateProductWithVariants`.
        isService: z.boolean().optional(),
        allowZeroMaterialsWorkOrder: z.boolean().optional(),
        // «يُباع بالطلب» (0318): صفةُ صنفٍ مخزنيّ يُسمح ببيعه قبل توريده. نمط PATCH كسابقيه —
        // غيابُه يُبقي القيمة. الحارس الدلاليّ (لا خدمة/بكج/أمانة) في `updateProductWithVariants`.
        allowBackorder: z.boolean().optional(),
        isConsignment: z.boolean().optional(),
        consignorId: z.number().int().positive().nullish(),
        unitTemplate: z.array(updateUnitTemplateSchema).min(1),
        variants: z.array(editVariantSchema).min(1),
        // product-image-edit: صور المنتج العامّة (variantId=NULL). غياب الحقل ⇒ لا تُمَسّ؛ مصفوفة ⇒ توفيق.
        images: z.array(editImageSchema).max(200).optional(),
        // م٦ ق٨: سببُ التعديل — يُلحق بلقطة `recordVersions` ويظهر في سجلّ النسخ. اختياريّ.
        updateReason: z.string().max(500).nullish(),
        managerApproval: z
          .object({
            email: z.string().trim().min(1),
            password: z.string().min(1),
          })
          .optional(),
        recipeChange: productRecipeChangeSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      for (const v of input.variants)
        if (v.image?.startsWith("data:"))
          assertValidImageDataUrl(v.image, 2_000_000, true);
      // URL قديم مطابق للمخزَّن يمر لتعديل metadata؛ الخدمة ترفض أيّ إضافة/استبدال خارج Product Studio.
      // Data URL وحدها تحتاج فحص البايتات هنا قبل وصولها إلى حارس الخدمة fail-closed.
      for (const img of input.images ?? [])
        if (img.url?.startsWith("data:"))
          assertValidImageDataUrl(img.url, 2_000_000, true);
      const before = await getProductForVariantEdit(input.productId);
      if (input.isActive !== undefined && before && input.isActive !== before.isActive) {
        assertOperationAuthorized(ctx.user, "catalog.setProductActive");
      }
      const callerCanSeeCost = canSeeCostForUser(ctx.user);
      const fallbackExistingCost =
        before?.variants[0]?.costPrice && before.variants[0].costPrice.trim()
          ? before.variants[0].costPrice
          : "0.00";
      const sanitizedInput = {
        ...input,
        ...(!callerCanSeeCost
          ? {
              isConsignment: before?.isConsignment,
              consignorId: before?.consignorId ?? null,
            }
          : {}),
        variants: input.variants.map((v) => {
          const oldVariant = before?.variants.find((ov) => ov.id === v.id);
          const effectiveCost =
            callerCanSeeCost && v.costPrice && v.costPrice.trim()
              ? v.costPrice
              : (oldVariant?.costPrice ?? fallbackExistingCost);
          return {
            ...v,
            costPrice: effectiveCost,
            costChangeReason: callerCanSeeCost ? v.costChangeReason : undefined,
          };
        }),
      };
      // priceSanity (٣٠/٧): كل متغيّر يمرّ بحرّاس التكلفة/السعر/المعامل من قالب الوحدات المشترك
      // (baseRetail يمرَّر عبر السطر ⇒ يتقدّم على المشترك للوحدة الأساس). المصدر: shared/priceSanity.
      for (const v of sanitizedInput.variants) {
        const pricings: UnitPricing[] = sanitizedInput.unitTemplate.map((u) => {
          const priceOf = (tier: "RETAIL" | "WHOLESALE" | "GOVERNMENT") =>
            u.prices.find((p) => p.priceTier === tier)?.price ?? null;
          const retail =
            u.isBaseUnit && v.baseRetail ? v.baseRetail : priceOf("RETAIL");
          return {
            unitName: u.unitName,
            conversionFactor: u.isBaseUnit ? "1" : u.conversionFactor,
            isBaseUnit: u.isBaseUnit,
            retail,
            wholesale: priceOf("WHOLESALE"),
            government: priceOf("GOVERNMENT"),
          };
        });
        assertVariantSanityOrThrow(v.color || v.sku, v.costPrice, pricings, {
          redactCost: !canSeeCostForUser(ctx.user),
        });
      }
      let approvedByManagerId: number | null = null;
      if (sanitizedInput.managerApproval) {
        approvedByManagerId = await verifyManagerApproval(
          sanitizedInput.managerApproval,
          ctx,
          ctx.user.branchId ?? undefined,
        );
      }
      // priceSanity L1.7: حارس السبب + اعتماد المدير المستقل للتغيير الكارثي.
      for (const v of sanitizedInput.variants) {
        const oldVariant = before?.variants.find((ov) => ov.id === v.id);
        if (oldVariant) {
          assertCostChangeReasonOrThrow(
            v.color || v.sku,
            oldVariant.costPrice,
            v.costPrice,
            v.costChangeReason,
            {
              actorUserId: ctx.user.id,
              actorIsOwner: ctx.user.isOwner === true,
              approvedByManagerId,
            },
          );
        }
      }
      const res = await updateProductWithVariants(sanitizedInput, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        permissionsOverride: (ctx.user.permissionsOverride ?? null) as any,
      });
      // بدائل الباركود صارت تُوفَّق ذرّياً داخل المعاملة نفسها.
      const aliasWarnings: string[] = [];
      const syncRes = await trySyncActiveFullStocktakeScopes();
      await logAudit(ctx, {
        action: "product.update",
        entityType: "product",
        entityId: input.productId,
        // المسار د-١ (١٧/٨): لقطة التدقيق كانت `{id, sku, isActive}` فقط ⇒ **تعديل سعرٍ أو تكلفةٍ
        // لا يترك أيّ أثرٍ رقميّ**: يبقى «مَن ومتى» بلا «مِن كم إلى كم»، فلا يمكن مراجعة تسعيرٍ
        // بأثرٍ رجعيّ ولا ردّ اعتراضِ زبونٍ على سعر. أُضيفت التكلفة وسعر وحدة الأساس لكل متغيّر
        // وشرائح أسعار الوحدات على الطرفين. (لا آلية إعادة تقييمٍ جديدة — `postCostRevaluation`
        // قائمةٌ وتُرحّل قيد ADJUST؛ إضافة طبقةٍ ثانية كانت ستُنتج قيوداً مزدوجة.)
        oldValue: {
          name: before?.name,
          variants:
            before?.variants.map((v) => ({
              id: v.id,
              sku: v.sku,
              isActive: v.isActive,
              costPrice: v.costPrice,
              baseRetail: v.baseRetail,
            })) ?? [],
          unitPrices:
            before?.unitTemplate.map((u) => ({
              unitName: u.unitName,
              retail: u.retail,
              wholesale: u.wholesale,
              government: u.government,
            })) ?? [],
        },
        newValue: {
          name: input.name,
          added: (res as { added?: number }).added ?? 0,
          variants: input.variants.map((v) => ({
            id: v.id ?? null,
            sku: v.sku,
            isActive: v.isActive,
            costPrice: v.costPrice,
            baseRetail: v.baseRetail ?? null,
          })),
          unitPrices: input.unitTemplate.map((u) => ({
            unitName: u.unitName,
            retail:
              u.prices.find((p) => p.priceTier === "RETAIL")?.price ?? null,
            wholesale:
              u.prices.find((p) => p.priceTier === "WHOLESALE")?.price ?? null,
            government:
              u.prices.find((p) => p.priceTier === "GOVERNMENT")?.price ?? null,
          })),
        },
      });
      return { ...res, aliasWarnings, ...syncRes };
    }),

  // ═══ م٦ ق٨ — سجلّ النسخ والاستعادة (تكشف التكلفة ⇒ مدير فأعلى، كـgetForVariantEdit) ═══
  /** النسخ الأحدث أوّلاً، مع «الحقول المتغيّرة» لكلٍّ. */
  productVersions: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive(), limit: z.number().int().positive().max(200).optional() }))
    .query(({ input }) => listProductVersions(input.productId, input.limit)),

  /** «ما الذي تغيّر» حقلاً بحقل بين نسخةٍ والتي تليها (أو الحالة الحاليّة للأحدث). */
  productVersionDiff: productsManagerProcedure
    .input(z.object({ productId: z.number().int().positive(), versionNumber: z.number().int().positive() }))
    .query(({ input }) => getProductVersionDiff(input.productId, input.versionNumber)),

  /**
   * الاستعادة = تعديلٌ جديد بحمولةٍ قديمة يمرّ بكلّ حرّاس التعديل (التكلفة/ثبات الأساس/العقلانية/…)،
   * ويكتب لقطةً للحالة قبل الاستعادة فتبقى هي أيضاً قابلةً للتراجع. الصورُ خارج نطاقها.
   */
  restoreProductVersion: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        versionNumber: z.number().int().positive(),
        reason: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // الاستعادةُ تعديلٌ ⇒ تُنسب إلى الفرع كما يُنسب `updateProductVariants` أعلاه حرفياً (الأدمن/المالك
      // يعبُر البوّابة بلا فرعٍ مُسنَد). الفرعُ هنا **إسنادٌ** فقط (`recordVersions.branchId`/`auditLogs.branchId`)
      // — لا مخزونَ يتحرّك بالاستعادة، والدَّينُ الموروث (الافتراض ١ للأدمن بلا فرع) يُغلَق مع أخواته الإحدى عشرة معاً.
      const res = await restoreProductVersion(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      });
      const syncRes = await trySyncActiveFullStocktakeScopes();
      await logAudit(ctx, {
        action: "product.restoreVersion",
        entityType: "product",
        entityId: input.productId,
        newValue: {
          restoredFromVersion: res.restoredFromVersion,
          snapshotVersion: res.versionNumber,
          reason: input.reason ?? null,
        },
      });
      return { ...res, ...syncRes };
    }),

  assignBarcode: productsManagerProcedure
    .input(
      z.object({
        productUnitId: z.number().int().positive(),
        barcode: barcodeStorageString,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await assignBarcode(input.productUnitId, input.barcode);
      await logAudit(ctx, {
        action: "product.assignBarcode",
        entityType: "productUnit",
        entityId: input.productUnitId,
        newValue: { barcode: input.barcode },
      });
      return res;
    }),

  /**
   * **priceSanity L1.4 (٣٠/٧):** إحصاءات فئة/ماركة/نوع منتج — للمرافق الحيّ في `MoneyInput`.
   * تعيد min/max/median للتكلفة على مستوى الفئة (والاختياريّ ماركة+نوع) للمقارنة البصريّة أثناء
   * الكتابة. تحسب على المتغيّرات النشطة غير الأمانة فقط بتكلفة > 0.
   */
  categoryStats: productsManagerProcedure
    .input(
      z.object({
        categoryId: z.number().int().positive().nullable(),
        brand: z.string().max(80).nullish(),
        productType: z.string().max(80).nullish(),
        excludeProductId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      if (!canSeeCostForUser(ctx.user)) {
        return { n: 0, minCost: null, maxCost: null, medianCost: null };
      }
      return getCategoryCostStats(input);
    }),

  /**
   * **priceSanity L1.6 (٣٠/٧):** آخر تكلفة شراء لمتغيّر (من `purchaseOrderItems`). تُستعمَل لعرض
   * زرّ «استعمل آخر شراء» في محرِّر المنتج ⇒ يُغلق دورة الخطأ اليدوي (الملاك يحفظون آخر تكلفة
   * على الورقة/الذاكرة، والاستعمال هنا مباشرٌ من فاتورة موثَّقة). التكلفة **لكل وحدة الأساس**
   * (total / baseQuantity) — كي تتّسق مع `productVariants.costPrice`.
   */
  lastPurchaseCost: productsManagerProcedure
    .input(z.object({ variantId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      if (!canSeeCostForUser(ctx.user)) return null;
      const elevated = ctx.user.role === "admin" || ctx.user.isOwner === true;
      if (!elevated && ctx.user.branchId == null) return null;
      const scopedBranchId = elevated ? null : Number(ctx.user.branchId);
      return getLastPurchaseCostForVariant(input.variantId, scopedBranchId);
    }),

  /** الباركودات البديلة لوحدة المنتج (aliases): نفس السلعة/التكلفة/السعر/المخزون بعدّة باركودات. */
  listUnitBarcodes: productsReadProcedure
    .input(z.object({ productUnitId: z.number().int().positive() }))
    .query(({ input }) => listUnitBarcodes(input.productUnitId)),

  /** مراجعة القراءة فقط للتصادمات التاريخية للباركود بعد التطبيع المعياري. */
  legacyBarcodeConflicts: productsManagerProcedure.query(() =>
    listLegacyBarcodeConflicts(),
  ),

  /** بدائل عدّة وحدات دفعةً واحدة — منتقي «أيّ باركود يُطبع؟» في شاشة الملصقات (بلا N+1). */
  listUnitBarcodesMany: productsReadProcedure
    .input(
      z.object({
        productUnitIds: z.array(z.number().int().positive()).max(500),
      }),
    )
    .query(({ input }) => listUnitBarcodesMany(input.productUnitIds)),

  /** يحلّ (variantId + unitName) إلى productUnitId — يُستعمَل من الواجهة لفتح شاشة البدائل. */
  resolveProductUnitId: productsReadProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        unitName: z.string().min(1).max(40),
      }),
    )
    .query(({ input }) =>
      resolveProductUnitId(input.variantId, input.unitName),
    ),

  addUnitBarcodeAlias: productsManagerProcedure
    .input(
      z.object({
        productUnitId: z.number().int().positive(),
        barcode: barcodeStorageString,
        note: z.string().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await addUnitBarcodeAlias(
        input.productUnitId,
        input.barcode,
        input.note ?? null,
        ctx.user.id,
      );
      await logAudit(ctx, {
        action: "productUnit.addBarcodeAlias",
        entityType: "productUnit",
        entityId: input.productUnitId,
        newValue: { barcode: input.barcode.trim(), note: input.note ?? null },
      });
      return res;
    }),

  removeUnitBarcodeAlias: productsManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await removeUnitBarcodeAlias(input.id);
      await logAudit(ctx, {
        action: "productUnit.removeBarcodeAlias",
        entityType: "productUnitBarcode",
        entityId: input.id,
      });
      return res;
    }),

  /** قائمة الفئات (لمنتقي الفئة في شاشات المنتج ونطاق الجرد «حسب الفئة»). parentId لتجميعها شجرياً في الواجهة. */
  categories: productsReadProcedure.query(async () => {
    const db = getDb();
    if (!db) return [];
    // Codex P2 (٢٤/٨ على PR #758): «معطّلة» يجب أن تعني فعلاً «مخفيّةٌ عن نماذج التصنيف».
    // كان الاستعلامُ يُعيد كلَّ الفئات بلا فلترٍ، فلمّا تُعطَّل فئةٌ تبقى قابلةً للاختيار في
    // ProductNew/ServiceForm/BundleForm/SimpleProductForm/Inventory ⇒ الشرح يكذبُ على المدير.
    // فلترُ `isActive=true` هنا وحده يُصلح كلَّ المستهلكين. الفئاتُ الفرعيةُ المعطَّلة كذلك
    // (المعنى واحد). شاشةُ الإدارة (`categoriesAdmin`) تظلّ تُظهر الكلَّ بالطبع.
    return db
      .select({
        id: categories.id,
        name: categories.name,
        parentId: categories.parentId,
      })
      .from(categories)
      .where(eq(categories.isActive, true))
      .orderBy(asc(categories.sortOrder), asc(categories.name));
  }),

  /* ============================ إدارة الفئات (categories CRUD + دمج + نقل) ============================ */

  /** قائمة الفئات بعدد منتجاتها لشاشة الإدارة (يكشف عدّاً فقط ⇒ مدير فأعلى). */
  categoriesAdmin: productsManagerProcedure.query(() => listCategoriesAdmin()),

  createCategory: productsManagerProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        description: z.string().max(1000).nullish(),
        // أقسام فرعية (٢٩/٧): parentId اختياري — إن حُدِّد يجب أن يكون فئة رئيسية (لا فئة فرعية أخرى).
        parentId: z.number().int().positive().nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await createCategory(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
      });
      await logAudit(ctx, {
        action: "category.create",
        entityType: "category",
        entityId: res.id,
        newValue: { name: res.name, parentId: input.parentId ?? null },
      });
      return res;
    }),

  updateCategory: productsManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().min(1).max(255).optional(),
        description: z.string().max(1000).nullish(),
        isActive: z.boolean().optional(),
        // أقسام فرعية: undefined=بلا تغيير، null=ترقية لفئة رئيسية، رقم=نقل تحت تلك الفئة الرئيسية.
        parentId: z.number().int().positive().nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await updateCategory(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
      });
      await logAudit(ctx, {
        action: "category.update",
        entityType: "category",
        entityId: input.id,
        newValue: {
          name: input.name,
          description: input.description,
          isActive: input.isActive,
          parentId: input.parentId,
        },
      });
      return res;
    }),

  deleteCategory: productsManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reassignToId: z.number().int().positive().nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await deleteCategory(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
      });
      await logAudit(ctx, {
        action: "category.delete",
        entityType: "category",
        entityId: input.id,
        newValue: {
          reassigned: res.reassigned,
          reassignedTo: res.reassignedTo,
        },
      });
      return res;
    }),

  mergeCategories: productsManagerProcedure
    .input(
      z.object({
        sourceIds: z.array(z.number().int().positive()).min(1),
        targetId: z.number().int().positive(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await mergeCategories(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
      });
      await logAudit(ctx, {
        action: "category.merge",
        entityType: "category",
        entityId: input.targetId,
        oldValue: { sourceIds: input.sourceIds },
        newValue: {
          moved: res.moved,
          deleted: res.deleted,
          targetId: res.targetId,
        },
      });
      return res;
    }),

  /** نقل منتجات محدّدة إلى فئة (categoryId=null ⇒ بلا فئة) — للنقل الجماعي من قائمة المنتجات. */
  reassignProducts: productsManagerProcedure
    .input(
      z.object({
        productIds: z.array(z.number().int().positive()).min(1).max(2000),
        categoryId: z.number().int().positive().nullable(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await reassignProducts(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
      });
      await logAudit(ctx, {
        action: "product.reassignCategory",
        entityType: "product",
        entityId: input.productIds[0] ?? null,
        newValue: {
          productIds: input.productIds,
          categoryId: input.categoryId,
          moved: res.moved,
        },
      });
      return res;
    }),

  /** تصحيح اسم وحدة (أساس أو عبوة فرعية) في مكانها عبر جميع متغيّرات الصنف. */
  renameProductUnit: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        oldUnitName: z.string().trim().min(1).max(40),
        newUnitName: z.string().trim().min(1).max(40),
        reason: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await renameProductUnit(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      });
      await trySyncActiveFullStocktakeScopes();
      return res;
    }),

  /** تعديل أو استبدال عبوة فرعية (المعامل والأسعار والباركود) بأمان حتى بعد وجود فواتير سابقة. */
  supersedeSubUnit: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        targetUnitName: z.string().trim().min(1).max(40),
        newUnitName: z.string().trim().min(1).max(40),
        newConversionFactor: z.string().trim().min(1).max(20),
        isStoreSaleUnit: z.boolean().optional(),
        prices: z.array(priceSchema).min(1),
        unitBarcodes: z.record(z.string(), optionalBarcodeStorageString).optional(),
        reason: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const normalizedBarcodes: Record<string, string> | undefined = input.unitBarcodes
        ? Object.fromEntries(
            Object.entries(input.unitBarcodes).map(([k, v]) => [k, v ?? ""]),
          )
        : undefined;
      const res = await supersedeSubUnit(
        {
          ...input,
          unitBarcodes: normalizedBarcodes,
          canSeeCost: canSeeCostForUser(ctx.user),
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
      );
      await trySyncActiveFullStocktakeScopes();
      return res;
    }),

  /** معاينة حسابية لتفكيك وحدة الأساس (1 وحدة -> وحدتان: قطعة + عبوة) قبل التنفيذ. */
  previewSplitBaseUnit: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        splitFactor: z.string().trim().min(1).max(20),
        newBaseUnitName: z.string().trim().min(1).max(40),
        packUnitName: z.string().trim().min(1).max(40),
        basePrices: z.array(priceSchema).optional(),
        packPrices: z.array(priceSchema).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const preview = await previewSplitBaseUnit(input);
      const { redactedWarnings, ...publicPreview } = preview;
      if (canSeeCostForUser(ctx.user)) return publicPreview;
      return {
        ...publicPreview,
        warnings: redactedWarnings,
        variants: publicPreview.variants.map((v) => ({
          ...v,
          oldCostPrice: "0.00",
          newCostPrice: "0.00",
        })),
        branchRows: publicPreview.branchRows.map((r) => ({
          ...r,
          oldValuationIqd: "0.00",
          newValuationIqd: "0.00",
          roundingResidualIqd: "0.00",
        })),
        totalOldValuationIqd: "0.00",
        totalNewValuationIqd: "0.00",
        totalRoundingResidualIqd: "0.00",
      };
    }),

  /** تنفيذ تفكيك وتصحيح وحدة الأساس ذرياً (1 وحدة -> وحدتان: قطعة + عبوة بمعاملها وأسعارها). */
  splitBaseUnit: productsManagerProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        splitFactor: z.string().trim().min(1).max(20),
        newBaseUnitName: z.string().trim().min(1).max(40),
        packUnitName: z.string().trim().min(1).max(40),
        packIsStoreSaleUnit: z.boolean().optional(),
        transferExistingBarcodeToPack: z.boolean().optional(),
        basePrices: z.array(priceSchema).min(1),
        packPrices: z.array(priceSchema).min(1),
        baseBarcodes: z.record(z.string(), optionalBarcodeStorageString).optional(),
        packBarcodes: z.record(z.string(), optionalBarcodeStorageString).optional(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const cleanMap = (rec?: Record<string, string | null | undefined>) =>
        rec ? Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, v ?? ""])) : undefined;
      const res = await splitBaseUnit(
        {
          ...input,
          baseBarcodes: cleanMap(input.baseBarcodes),
          packBarcodes: cleanMap(input.packBarcodes),
          canSeeCost: canSeeCostForUser(ctx.user),
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
      );
      await trySyncActiveFullStocktakeScopes();
      return res;
    }),

  /** وحدات الأصناف التي تغيّرت أسعارها اليوم بتوقيت بغداد — لطباعة ملصقات الرف بنقرة واحدة. */
  priceChangedUnitsToday: productsReadProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(500).default(200),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(({ input }) =>
      listTodayPriceChangedUnitIds({
        limit: input?.limit ?? 200,
        offset: input?.offset ?? 0,
      }),
    ),
});
