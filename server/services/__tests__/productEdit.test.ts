/**
 * اختبارات productEditService (قراءة+تعديل منتج بنموذج المتغيّرات المستقلة) — فجوة موثَّقة:
 * شقيق catalogService.createProduct المُغطّى جيّداً، لكن مسار التعديل (updateProductVariants،
 * managerProcedure) كان بصفر تغطية رغم تعقيده الذرّي (متغيّرات/وحدات/أسعار/باركود/صور).
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { getProductForVariantEdit, updateProductWithVariants } from "../productEditService";
import { updateProduct } from "../catalog/productUpdate";
import { createOnlineOrder } from "../onlineOrderService";
import { loadProductForUpdateOrThrow } from "../catalog/productUpdateGuards";
import { withTx } from "../tx";
import { createRecipe, getRecipeForProduct, updateRecipe } from "../recipeService";
import { truncateTables } from "./__testUtils__";

const actor = { userId: 1, branchId: 1 };

const TABLES = [
  "inventoryMovements",
  "accountingEntries",
  "invoiceItems",
  "invoices",
  "onlineOrderItems",
  "onlineOrders",
  "storeSettings",
  "branchStock",
  "stocktakeItems",
  "stocktakeAssignments",
  "stocktakeSessions",
  "productPrices",
  "productUnits",
  "productImageJobs",
  "productImages",
  "productVariants",
  "products",
  "customers",
  "suppliers",
  "users",
  "branches",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function reset() {
  await truncateTables(TABLES);
}

async function seedBase() {
  const d = db();
  await d.insert(s.branches).values([{ id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" }]);
  await d.insert(s.users).values({ id: 1, openId: "local_admin", name: "المدير", role: "admin", loginMethod: "local" });
  // منتج ١: متغيّر واحد بوحدتين (قطعة أساس + درزن) وأسعار مفرد/جملة لكل وحدة.
  await d.insert(s.products).values({ id: 1, name: "دفتر ١٠٠ ورقة", productType: "قرطاسية" });
  await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "NB-100", color: "أزرق", costPrice: "500" });
  await d.insert(s.productUnits).values([
    { id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, barcode: "BC-PIECE-1" },
    { id: 2, variantId: 1, unitName: "درزن", conversionFactor: "12", isBaseUnit: false, barcode: "BC-DOZEN-1" },
  ]);
  await d.insert(s.productPrices).values([
    { productUnitId: 1, priceTier: "RETAIL", price: "1000.00" },
    { productUnitId: 1, priceTier: "WHOLESALE", price: "900.00" },
    { productUnitId: 2, priceTier: "RETAIL", price: "11000.00" },
  ]);
  await d.insert(s.branchStock).values({ variantId: 1, branchId: 1, quantity: 40 });
  // منتج ٢ منفصل — لاختبار تعارض الباركود/SKU عبر المنتجات.
  await d.insert(s.products).values({ id: 2, name: "قلم حبر" });
  await d.insert(s.productVariants).values({ id: 2, productId: 2, sku: "PEN-2", costPrice: "250" });
  await d.insert(s.productUnits).values({ id: 3, variantId: 2, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, barcode: "BC-PEN-2" });
}

async function seedInvoiceHistoryForProductOne() {
  await db().insert(s.invoices).values({
    id: 70,
    invoiceNumber: "INV-PRODUCT-CLASSIFICATION-HISTORY",
    sourceType: "POS",
    branchId: 1,
    subtotal: "1000.00",
    total: "1000.00",
    status: "PAID",
  });
  await db().insert(s.invoiceItems).values({
    invoiceId: 70,
    variantId: 1,
    productUnitId: 1,
    quantity: "1",
    baseQuantity: 1,
    unitPrice: "1000.00",
    unitCost: "500.00",
    total: "1000.00",
  });
}

beforeEach(async () => {
  await reset();
  await seedBase();
});

const baseTemplate = () => [
  { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }, { priceTier: "WHOLESALE" as const, price: "900.00" }] },
  { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
];

const recipeDefinition = () => ({
  name: "وصفة خدمة الاختبار", outputVariantId: 2, outputProductUnitId: 3,
  laborPerOutputBase: "0", wasteStdPct: "0", notes: "تعريف محفوظ",
  lines: [{ inputVariantId: 1, inputProductUnitId: 1, qtyPerOutputBase: "1.5000" }],
});
const productTwoUpdate = () => ({
  productId: 2, name: "خدمة معدلة مع الوصفة",
  unitTemplate: [{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000" }] }],
  variants: [{ id: 2, sku: "PEN-2", costPrice: "250", unitBarcodes: { قطعة: "BC-PEN-2" } }],
});

describe("حفظ المنتج ووصفته الذري", () => {
  beforeEach(async () => {
    await db().update(s.products).set({ isService: true, showInReception: true }).where(eq(s.products.id, 2));
  });

  it("يضيف الوصفة مع تعديل المنتج ويعيد بصمة النسخة المحفوظة", async () => {
    const res = await updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: null, expectedFingerprint: "NONE" } }, actor);
    const saved = await getRecipeForProduct(2);
    expect(saved.product.name).toBe("خدمة معدلة مع الوصفة");
    expect(saved.recipe?.lines[0].qtyPerOutputBase).toBe("1.5000");
    expect(saved.recipeFingerprint).not.toBe("NONE");
    expect(res.recipeFingerprint).toBe(saved.recipeFingerprint);
    expect(res.recipeId).toBe(saved.recipe?.id);
  });

  it("يصحح وصفة قائمة ويعيد بصمة التعريف الجديد", async () => {
    const created = await createRecipe(recipeDefinition(), actor);
    const before = await getRecipeForProduct(2);
    const res = await updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: created.recipeId, expectedFingerprint: before.recipeFingerprint, lines: [{ inputVariantId: 1, inputProductUnitId: 1, qtyPerOutputBase: "0.1250" }] } }, actor);
    const after = await getRecipeForProduct(2);
    expect(after.recipe?.id).toBe(created.recipeId);
    expect(after.recipe?.lines[0].qtyPerOutputBase).toBe("0.1250");
    expect(res.recipeFingerprint).toBe(after.recipeFingerprint);
  });

  it("يرجع تعديل المنتج كاملاً عند فشل تعريف الوصفة", async () => {
    await expect(updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: null, expectedFingerprint: "NONE", outputProductUnitId: 1 } }, actor)).rejects.toThrow(/وحدة الناتج/);
    const [product] = await db().select().from(s.products).where(eq(s.products.id, 2));
    expect(product.name).toBe("قلم حبر");
    expect((await getRecipeForProduct(2)).recipe).toBeNull();
  });

  it("يرفض مسودة بائتة بعد تصحيح الوصفة من جلسة أخرى", async () => {
    const created = await createRecipe(recipeDefinition(), actor);
    const before = await getRecipeForProduct(2);
    await updateRecipe(created.recipeId, { ...recipeDefinition(), notes: "تصحيح متزامن" });
    await expect(updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: created.recipeId, expectedFingerprint: before.recipeFingerprint } }, actor)).rejects.toMatchObject({ code: "CONFLICT" });
    const saved = await getRecipeForProduct(2);
    expect(saved.product.name).toBe("قلم حبر");
    expect(saved.recipe?.notes).toBe("تصحيح متزامن");
  });

  it("يرفض استخدام وصفة منتج آخر داخل حفظ المنتج", async () => {
    await db().insert(s.products).values({ id: 3, name: "ناتج آخر" });
    await db().insert(s.productVariants).values({ id: 3, productId: 3, sku: "OTHER-3", costPrice: "0" });
    await db().insert(s.productUnits).values({ id: 4, variantId: 3, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    const created = await createRecipe({ ...recipeDefinition(), outputVariantId: 3, outputProductUnitId: 4 }, actor);
    const before = await getRecipeForProduct(3);
    await expect(updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: created.recipeId, expectedFingerprint: before.recipeFingerprint } }, actor)).rejects.toThrow(/المنتج/);
    expect((await getRecipeForProduct(2)).recipe).toBeNull();
  });

  it("صلاحية المنتجات وحدها لا تمنح إنشاء وصفة ضمن الحفظ المركب", async () => {
    await db().insert(s.users).values({ id: 2, openId: "products_only", name: "مدير المنتجات", role: "manager", branchId: 1, permissionsOverride: { products: "FULL", inventory: "NONE" } });
    await expect(updateProductWithVariants({ ...productTwoUpdate(), recipeChange: { ...recipeDefinition(), recipeId: null, expectedFingerprint: "NONE" } }, { userId: 2, branchId: 1, role: "manager" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await getRecipeForProduct(2)).product.name).toBe("قلم حبر");
  });
});

describe("getProductForVariantEdit — القراءة", () => {
  it("منتج غير موجود ⇒ null", async () => {
    expect(await getProductForVariantEdit(999999)).toBeNull();
  });

  it("منتج بمتغيّرات: يقرأ الوحدات/الأسعار/الباركود/الرصيد بشكل صحيح", async () => {
    const p = await getProductForVariantEdit(1);
    expect(p).toBeTruthy();
    expect(p!.name).toBe("دفتر ١٠٠ ورقة");
    expect(p!.variants).toHaveLength(1);
    const v = p!.variants[0];
    expect(v.sku).toBe("NB-100");
    expect(v.baseRetail).toBe("1000.00");
    expect(v.unitBarcodes).toEqual({ قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" });
    expect(v.stockByBranch).toEqual({ 1: 40 });
    expect(p!.unitTemplate).toHaveLength(2);
    expect(p!.unitTemplate[0].unitName).toBe("قطعة");
    expect(p!.unitTemplate[0].retail).toBe("1000.00");
    expect(p!.unitTemplate[0].wholesale).toBe("900.00");
  });

  it("منتج بلا متغيّرات: يُعيد قالب افتراضي (قطعة) ومتغيّرات فارغة", async () => {
    await db().insert(s.products).values({ id: 3, name: "منتج فارغ" });
    const p = await getProductForVariantEdit(3);
    expect(p).toBeTruthy();
    expect(p!.variants).toEqual([]);
    expect(p!.unitTemplate).toEqual([{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, isStoreSaleUnit: true, retail: "", wholesale: "", government: "" }]);
  });
});

describe("updateProductWithVariants — الكتابة", () => {
  it.each([null, "طباعة قديمة"])("يحفظ خدمة قديمة ذات تاريخ دون ترقية تصنيفها %s عند عدم تغيير التوجيه", async (productType) => {
    await db().update(s.products).set({ isService: true, productType, showInReception: true }).where(eq(s.products.id, 1));
    await db().update(s.branchStock).set({ quantity: 0 }).where(eq(s.branchStock.variantId, 1));
    await seedInvoiceHistoryForProductOne();
    await updateProductWithVariants({
      productId: 1, name: "خدمة قديمة مصححة", productType, isService: true, showInReception: true,
      unitTemplate: baseTemplate(),
      variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
    }, actor);
    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.productType).toBe(productType);
    expect(product.name).toBe("خدمة قديمة مصححة");
    await updateProductWithVariants({
      productId: 1, productType: "وصف مصحح", isService: true, showInReception: true,
      unitTemplate: baseTemplate(),
      variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
    }, actor);
    expect((await db().select().from(s.products).where(eq(s.products.id, 1)))[0].productType).toBe("وصف مصحح");
  });

  it("تحديث متغيّر موجود: يغيّر الاسم/السعر في نفس الصفّ ويصون التكلفة ذات الرصيد", async () => {
    const r = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة (مُحدَّث)",
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    expect(r.added).toBe(0);

    const rows = await db().select().from(s.productVariants).where(eq(s.productVariants.productId, 1));
    expect(rows).toHaveLength(1);
    expect(rows[0].costPrice).toBe("500.00");
    const prod = (await db().select().from(s.products).where(eq(s.products.id, 1)))[0];
    expect(prod.name).toBe("دفتر ١٠٠ ورقة (مُحدَّث)");
  });

  it("يمنع تغيير الصنف المخزني إلى خدمة بعد وجود بند فاتورة حتى مع رصيد صفري", async () => {
    await db().update(s.branchStock).set({ quantity: 0 }).where(eq(s.branchStock.variantId, 1));
    await seedInvoiceHistoryForProductOne();

    await expect(updateProductWithVariants(
      { productId: 1, isService: true, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/أنشئ منتجاً جديداً/);

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.isService).toBe(false);
  });

  it("يمنع تغيير productType بعد وجود بند فاتورة لأن نوعه يحدد مسار البيع", async () => {
    await seedInvoiceHistoryForProductOne();

    await expect(updateProductWithVariants(
      { productId: 1, productType: "DIGITAL_CARD", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/أنشئ منتجاً جديداً/);

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.productType).toBe("قرطاسية");
  });

  it("يسمح بتعديل منتج مخزني عادي له تاريخ فواتير وتفعيل توجيهات المبيعات وعروض الأسعار دون اعتباره تغييراً في التصنيف المالي", async () => {
    await seedInvoiceHistoryForProductOne();

    await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة معدل",
        showInReception: true,
        showInQuotations: true,
        showInAdvancedSales: true,
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.name).toBe("دفتر ١٠٠ ورقة معدل");
    expect(product.productType).toBe("قرطاسية");
    expect(product.isService).toBe(false);
    expect(product.showInReception).toBe(true);
    expect(product.showInQuotations).toBe(true);
    expect(product.showInAdvancedSales).toBe(true);
  });

  it("يسمح بتعديل منتج مخزني productType له NULL وله تاريخ فواتير مع تفعيل توجيهات المبيعات", async () => {
    await db().update(s.products).set({ productType: null }).where(eq(s.products.id, 1));
    await seedInvoiceHistoryForProductOne();

    await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة (نوع فارغ)",
        productType: null,
        showInReception: true,
        showInQuotations: true,
        showInAdvancedSales: true,
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.productType).toBeNull();
    expect(product.showInReception).toBe(true);
    expect(product.showInQuotations).toBe(true);
    expect(product.showInAdvancedSales).toBe(true);
  });

  it("يمنع تغيير التصنيف بعد حركة مخزون سابقة حتى إن لم تُصدر فاتورة بعد", async () => {
    await db().insert(s.inventoryMovements).values({
      variantId: 1,
      branchId: 1,
      movementType: "OUT",
      quantity: 1,
      signedDelta: -1,
      referenceType: "WORKORDER",
      referenceId: 900,
    });

    await expect(updateProductWithVariants(
      { productId: 1, productType: "DIGITAL_CARD", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/أنشئ منتجاً جديداً/);

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.productType).toBe("قرطاسية");
  });

  it("يمنع تغيير وسم الأمانة أو المودِع بعد وجود بند فاتورة حتى مع رصيد صفري", async () => {
    await db().update(s.branchStock).set({ quantity: 0 }).where(eq(s.branchStock.variantId, 1));
    await seedInvoiceHistoryForProductOne();

    await expect(updateProductWithVariants(
      { productId: 1, isConsignment: true, consignorId: 99, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/أنشئ منتجاً جديداً/);

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(product.isConsignment).toBe(false);
    expect(product.consignorId).toBeNull();

    await db().insert(s.suppliers).values([
      { id: 98, name: "المودِع التاريخي", supplierKind: "CONSIGNOR" },
      { id: 99, name: "المودِع الجديد", supplierKind: "CONSIGNOR" },
    ]);
    await db().update(s.products).set({ isConsignment: true, consignorId: 98 }).where(eq(s.products.id, 1));

    await expect(updateProductWithVariants(
      { productId: 1, isConsignment: true, consignorId: 99, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/أنشئ منتجاً جديداً/);

    const [unchangedConsignor] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(unchangedConsignor.isConsignment).toBe(true);
    expect(Number(unchangedConsignor.consignorId)).toBe(98);
  });

  const swapToBase = (unitName: string) => ({
    productId: 1,
    unitTemplate: [{ unitName, conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] }],
    variants: [{ id: 1, sku: "NB-100", costPrice: "550", unitBarcodes: { [unitName]: "BC-U-1" } }],
  });

  // #2 (تدقيق ١١/٨، بعد ٣ جولات مراجعة Codex): وحدة الأساس **ثابتةٌ** لمتغيّرٍ قائم — يُرفَض تبديلها أو
  // إعادة تسميتها في مسار القالب (يُدرِج صفّاً جديداً ويُعطّل القديم ⇒ تفسيرٌ مقلوبٌ للكمّيات أو مراجعُ
  // وحدةٍ متدلّية). قاعدةٌ ساكنةٌ بلا حصرِ ارتباطاتٍ ولا قفل — تُغلق سباقات/فجوات الجولات الثلاث دفعةً واحدة.

  it("#2: ترقية وحدةٍ قائمةٍ (درزن) إلى الأساس لمتغيّرٍ قائم ⇒ يُرفض", async () => {
    await expect(updateProductWithVariants(swapToBase("درزن"), actor)).rejects.toThrow(/تبديل وحدة الأساس/);
    const [bs] = await db().select().from(s.branchStock).where(eq(s.branchStock.variantId, 1));
    expect(bs.quantity).toBe(40); // ذرّية — لا مساس بالرصيد
  });

  it("#2 (Codex P1#5): إعادة تسمية الأساس إلى اسمٍ جديد (حبة) في مسار القالب ⇒ يُرفض (يُعطّل الصفّ القديم فتتدلّى مراجعه)", async () => {
    // مسار القالب لا يُعيد التسمية في مكانها: يُدرِج «حبة» ويُعطّل «قطعة» ⇒ عروض/طلبات معلّقة تُشير للقديم تتعطّل.
    await expect(updateProductWithVariants(swapToBase("حبة"), actor)).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2: إبقاء الأساس نفسه (قطعة) ⇒ مسموح (لا تغيير هويّة)", async () => {
    const r = await updateProductWithVariants(
      { productId: 1, name: "دفتر", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    );
    expect(r.added).toBe(0); // الأساس ما زال «قطعة» فلا يُفعَّل الحارس
  });

  it("يمنع تغيير معامل وحدة مرتبطة بطلب متجر نشط في مساري التعديل", async () => {
    await db().insert(s.customers).values({ id: 10, name: "زبون متجر", phone: "+9647701234567" });
    await db().insert(s.onlineOrders).values({ id: 10, orderNumber: "ORD-UNIT-LOCK", customerId: 10, branchId: 1, subtotal: "11000.00", total: "11000.00", status: "PENDING" });
    await db().insert(s.onlineOrderItems).values({ onlineOrderId: 10, variantId: 1, productUnitId: 2, quantity: "1", baseQuantity: 12, unitPrice: "11000.00", total: "11000.00" });
    const changedTemplate = baseTemplate().map((unit) => unit.unitName === "درزن" ? { ...unit, conversionFactor: "24" } : unit);

    await expect(updateProductWithVariants(
      { productId: 1, name: "دفتر", unitTemplate: changedTemplate, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toThrow(/طلب متجر نشط/);

    await expect(updateProduct(
      { productId: 1, name: "دفتر", variants: [{ id: 1, sku: "NB-100", costPrice: "500", units: [
        { id: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL", price: "1000.00" }] },
        { id: 2, unitName: "درزن", conversionFactor: "24", isBaseUnit: false, prices: [{ priceTier: "RETAIL", price: "11000.00" }] },
      ] }] },
      actor,
    )).rejects.toThrow(/طلب متجر نشط/);

    await db().update(s.onlineOrders).set({ status: "CANCELLED" }).where(eq(s.onlineOrders.id, 10));
    await expect(updateProductWithVariants(
      { productId: 1, name: "دفتر", unitTemplate: changedTemplate, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).resolves.toBeTruthy();
  });

  it("سباق إنشاء طلب مقابل تغيير العامل لا يثبت baseQuantity بائتة ولا يقع في deadlock", async () => {
    await db().update(s.products).set({ showInStore: true }).where(eq(s.products.id, 1));
    await db().update(s.productUnits).set({ isStoreSaleUnit: true }).where(eq(s.productUnits.id, 2));
    await db().insert(s.storeSettings).values({ id: 1, fulfillmentBranchId: 1, isOpen: true });
    const changedTemplate = baseTemplate().map((unit) => unit.unitName === "درزن" ? { ...unit, conversionFactor: "24" } : unit);

    const [createResult, editResult] = await Promise.allSettled([
      createOnlineOrder({
        customerName: "زبون سباق العامل", customerPhone: "07705550123", governorate: "baghdad",
        addressText: "بغداد", clientRequestId: "factor-race-order",
        lines: [{ productUnitId: 2, quantity: 1 }],
      }),
      updateProductWithVariants(
        { productId: 1, name: "دفتر", unitTemplate: changedTemplate, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
        actor,
      ),
    ]);

    expect([createResult.status, editResult.status]).toContain("fulfilled");
    const currentFactor = Number((await db().select({ factor: s.productUnits.conversionFactor }).from(s.productUnits).where(eq(s.productUnits.id, 2)))[0].factor);
    const activeItems = await db()
      .select({ quantity: s.onlineOrderItems.quantity, baseQuantity: s.onlineOrderItems.baseQuantity })
      .from(s.onlineOrderItems)
      .innerJoin(s.onlineOrders, eq(s.onlineOrderItems.onlineOrderId, s.onlineOrders.id))
      .where(eq(s.onlineOrders.status, "PENDING"));
    for (const item of activeItems) expect(Number(item.baseQuantity)).toBe(Number(item.quantity) * currentFactor);
  });

  it("#2 (Codex جولة٤ P1): أساسٌ **معطَّل** مع رصيدٍ + ترقية أخرى ⇒ يُرفض (الرصيد ما زال مُقوَّماً بالأساس القديم)", async () => {
    // تعطيل صفّ الأساس «قطعة» لا يجعل المتغيّر «جديداً» — رصيده 40 ما زال مُقوَّماً بالأساس القديم.
    await db().update(s.productUnits).set({ isActive: false }).where(eq(s.productUnits.id, 1));
    await expect(updateProductWithVariants(swapToBase("درزن"), actor)).rejects.toThrow(/تبديل وحدة الأساس/);
    const [bs] = await db().select().from(s.branchStock).where(eq(s.branchStock.variantId, 1));
    expect(bs.quantity).toBe(40);
  });

  it("#2: متغيّرٌ بلا أيّ صفّ أساسٍ إطلاقاً (جديدٌ تماماً) ⇒ يُسمح بتثبيت أساسه أوّل مرّة", async () => {
    await db().insert(s.products).values({ id: 5, name: "منتج بلا وحدات" });
    await db().insert(s.productVariants).values({ id: 5, productId: 5, sku: "V5", costPrice: "100" }); // بلا productUnits
    const r = await updateProductWithVariants(
      { productId: 5, unitTemplate: [{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "500.00" }] }], variants: [{ id: 5, sku: "V5", costPrice: "100", unitBarcodes: {} }] },
      actor,
    );
    expect(r).toBeTruthy();
    const base = (await db().select().from(s.productUnits).where(and(eq(s.productUnits.variantId, 5), eq(s.productUnits.isBaseUnit, true))))[0];
    expect(base?.unitName).toBe("قطعة");
  });

  it("#2 (Codex جولة٤ P2): اسم الأساس المخزَّن بمسافةٍ زائدة + قالبٌ مقصوص ⇒ يُرفض (upsertVariantUnits يستبدل الصفّ فتتدلّى مراجعه)", async () => {
    // اسمٌ مخزَّنٌ خامٌ بمسافةٍ زائدة (يكتبه المسار الحامل للمعرّف بلا قصّ). القالب المقصوص «قطعة» لا يطابقه
    // في upsertVariantUnits (يقارن الخام) فيُدرِج صفّاً جديداً ويُعطّل القديم ⇒ يجب أن يرفض الحارس مسبقاً.
    await db().update(s.productUnits).set({ unitName: "قطعة " }).where(eq(s.productUnits.id, 1));
    await expect(
      updateProductWithVariants(
        { productId: 1, name: "دفتر", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "550", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
        actor,
      ),
    ).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2 (المسار الحامل للمعرّف): إعادة تسمية الأساس **في مكانه** (نفس المعرّف) ⇒ مسموحة (الصفّ يبقى، مراجعه سليمة)", async () => {
    await updateProduct(
      {
        productId: 1,
        name: "دفتر",
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            units: [
              { id: 1, unitName: "علبة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
              { id: 2, unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
            ],
          },
        ],
      },
      actor,
    );
    const base = (await db().select().from(s.productUnits).where(and(eq(s.productUnits.id, 1), eq(s.productUnits.isBaseUnit, true))))[0];
    expect(base?.unitName).toBe("علبة"); // نفس الصفّ id=1 أُعيدت تسميته وما زال الأساس
  });

  it("⭐ إعادة تسمية وحدة فرعية مع الاحتفاظ بنفس الباركود ⇒ تحديث مكاني ناجح وبلا خطأ ER_DUP_ENTRY", async () => {
    // الوحدة 2 اسمها «درزن» وباركودها BC-DOZEN-1
    const renamedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "دزينة", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];
    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: renamedTemplate,
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            unitBarcodes: { قطعة: "BC-PIECE-1", دزينة: "BC-DOZEN-1" },
          },
        ],
      },
      actor,
    );
    expect(res).toBeTruthy();

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    expect(units).toHaveLength(2);
    const renamedUnit = units.find((u) => u.barcode === "BC-DOZEN-1");
    expect(renamedUnit).toBeDefined();
    expect(renamedUnit?.unitName).toBe("دزينة");
    expect(renamedUnit?.id).toBe(2); // تم التحديث في مكان نفس الصف دون كسر مراجع المعرّف
    expect(renamedUnit?.isActive).toBe(true);
  });

  it("⭐ إعادة تسمية وحدة مع تطبيع الباركود (أرقام عربية ومسافات) ⇒ مطابقة معيارية ناجحة وتحديث مكاني", async () => {
    // الوحدة 2 اسمها «درزن» وباركودها في القاعدة BC-DOZEN-1
    // إدخال باركود بأرقام مشرقية «BC-DOZEN-١ »
    const renamedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "دزينة-معدلة", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];
    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: renamedTemplate,
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            unitBarcodes: { قطعة: "BC-PIECE-1", "دزينة-معدلة": "BC-DOZEN-١ " },
          },
        ],
      },
      actor,
    );
    expect(res).toBeTruthy();

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    const renamedUnit = units.find((u) => u.unitName === "دزينة-معدلة");
    expect(renamedUnit).toBeDefined();
    expect(renamedUnit?.id).toBe(2); // تم التعرف على الوحدة وتحديثها مكانياً رغم اختلاف تمثيل الأرقام
    expect(renamedUnit?.barcode).toBe("BC-DOZEN-1"); // تم التخزين بالباركود المعياري
  });

  it("⭐ حل ملكية الباركود قبل مطابقة الاسم: إعادة تسمية وحدة لاسم وحدة محذوفة مع الاحتفاظ بباركودها ⇒ بلا تعارض", async () => {
    // لدينا في البذور: id=1 (قطعة، BC-PIECE-1)، id=2 (درزن، BC-DOZEN-1)
    // السيناريو: حذف «قطعة»، وإعادة تسمية «درزن» ليصبح اسمها «قطعة» مع الاحتفاظ بباركودها «BC-DOZEN-1»
    // وحدة الأساس تصبح «قطعة» (التي كانت درزن) بمعامل 1
    const renamedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
    ];
    // ملاحظة: قاعدة استقرار وحدة الأساس تمنع تغيير الأساس في مسار المعرف إن كان مختلفاً،
    // لكن في مسار القالب إن تم الاحتفاظ بنفس اسم وحدة الأساس
    // نفحص أن ملكية الباركود تحدد الصف id=2 وتفرغ باركود id=1 القديم المحذوف
    await db().update(s.productUnits).set({ barcode: "BC-OLD-BASE" }).where(eq(s.productUnits.id, 1));
    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: [
          { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
          { unitName: "باكيت", conversionFactor: "10", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "9000.00" }] },
        ],
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            // الوحدة «باكيت» أخذت باركود الدرزن BC-DOZEN-1 القديم، بينما لم يعد هناك درزن في القالب
            unitBarcodes: { قطعة: "BC-NEW-BASE", باكيت: "BC-DOZEN-1" },
          },
        ],
      },
      actor,
    );
    expect(res).toBeTruthy();

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    const packetUnit = units.find((u) => u.unitName === "باكيت");
    expect(packetUnit).toBeDefined();
    expect(packetUnit?.id).toBe(2); // أخذت الصف رقم 2 مباشرة بسبب ملكية الباركود
    expect(packetUnit?.barcode).toBe("BC-DOZEN-1");
  });

  it("⭐ صيانة باركود الوحدة المعطلة عند إزالتها من القالب دون نقل باركودها ⇒ لا يُمسح الباركود بل يبقى محجوزاً", async () => {
    // لدينا: id=1 (قطعة، BC-PIECE-1)، id=2 (درزن، BC-DOZEN-1)
    // السيناريو: إزالة «درزن» تماماً من القالب مع عدم تخصيص باركودها لأي وحدة جديدة
    const templateWithoutDozen = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
    ];
    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: templateWithoutDozen,
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            unitBarcodes: { قطعة: "BC-PIECE-1" },
          },
        ],
      },
      actor,
    );
    expect(res).toBeTruthy();

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    const disabledDozen = units.find((u) => u.id === 2);
    expect(disabledDozen).toBeDefined();
    expect(disabledDozen?.isActive).toBe(false); // تم تعطيلها
    expect(disabledDozen?.barcode).toBe("BC-DOZEN-1"); // باركودها محفوظ ولم يُفرغ (Codex P1)
  });

  it("⭐ محاذاة مطابقة الأساس مع حارس الهوية: تبديل الباركودات بين الأساس والفرعي لا يقلب معرّفات الصفوف", async () => {
    // لدينا id=1 (قطعة، أساس، BC-PIECE-1) و id=2 (درزن، فرعي، BC-DOZEN-1)
    // السيناريو: المستخدم بدل الباركودات: قطعة تأخذ BC-DOZEN-1 والدرزن يأخذ BC-PIECE-1 مع بقاء الأسماء
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];
    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: template,
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            unitBarcodes: { قطعة: "BC-DOZEN-1", درزن: "BC-PIECE-1" },
          },
        ],
      },
      actor,
    );
    expect(res).toBeTruthy();

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    const piece = units.find((u) => u.unitName === "قطعة");
    const dozen = units.find((u) => u.unitName === "درزن");

    // يجب أن يحافظ صف الأساس على معرّفه 1 وصف الدرزن على معرّفه 2 (لا تنقلب معاني المعرّفات الجنائية)
    expect(piece?.id).toBe(1);
    expect(piece?.isBaseUnit).toBe(true);
    expect(piece?.barcode).toBe("BC-DOZEN-1");

    expect(dozen?.id).toBe(2);
    expect(dozen?.isBaseUnit).toBe(false);
    expect(dozen?.barcode).toBe("BC-PIECE-1");
  });

  it("⭐ تفضيل الوحدة النشطة عند مطابقة الاسم لوجود صف معطل سابق بنفس الاسم", async () => {
    // إدخال صف معطل سابق بنفس الاسم «علبة»
    await db().insert(s.productUnits).values({
      variantId: 1,
      unitName: "علبة",
      conversionFactor: "6",
      isBaseUnit: false,
      isActive: false,
      barcode: "OLD-BOX-BC",
    });
    // وإدخال صف نشط حالي باسم «علبة»
    const [activeBox] = await db().insert(s.productUnits).values({
      variantId: 1,
      unitName: "علبة",
      conversionFactor: "6",
      isBaseUnit: false,
      isActive: true,
      barcode: null,
    });
    const activeBoxId = Number(activeBox.insertId);

    // تحديث بدون باركود للعلبة — المطابقة بالاسم يجب أن تختار الصف النشط لا المعطل
    const templateWithBox = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "علبة", conversionFactor: "6", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "5000.00" }] },
    ];
    await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة",
        unitTemplate: templateWithBox,
        variants: [
          {
            id: 1,
            sku: "NB-100",
            costPrice: "500",
            unitBarcodes: { قطعة: "BC-PIECE-1" },
          },
        ],
      },
      actor,
    );

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 1));
    const matchedBox = units.find((u) => u.unitName === "علبة" && u.isActive);
    expect(matchedBox?.id).toBe(activeBoxId);
  });

  it("#2 (المسار الحامل للمعرّف): ترقية صفٍّ آخر (id=2) إلى الأساس ⇒ يُرفض", async () => {
    await expect(
      updateProduct(
        {
          productId: 1,
          name: "دفتر",
          variants: [
            {
              id: 1,
              sku: "NB-100",
              costPrice: "550",
              units: [
                { id: 1, unitName: "قطعة", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
                { id: 2, unitName: "درزن", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
              ],
            },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2 (Codex جولة٥ P1): المسار الحامل للمعرّف — صفّ أساسٍ جديدٌ (بلا id) بنفس اسم الأساس ⇒ يُرفض (استبدالٌ يُدلّي مراجعه)", async () => {
    // يحذف صفّ الأساس القديم (id=1) ويُدرِج «قطعة» جديدةً بلا id ⇒ productUpdate يُعطّل id=1 ويُدرِج بديلاً؛
    // فلا يُخدَع الحارس بتطابق الاسم — غيابُ المعرّف في هذا المسار = استبدالٌ يُرفَض (لا مقارنةَ اسمٍ احتياطية).
    await expect(
      updateProduct(
        {
          productId: 1,
          name: "دفتر",
          variants: [
            {
              id: 1,
              sku: "NB-100",
              costPrice: "550",
              units: [
                { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
                { id: 2, unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
              ],
            },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2 (Codex جولة٦ P1): أساسٌ قديمٌ مستورَد (وحدةٌ معاملها ١ بلا عَلَم isBaseUnit) + رصيد ⇒ تبديله يُرفض", async () => {
    // نمط بيانات الاستيراد القديم (reorder.ts:213): لا عَلَم أساسٍ، لكن الوحدة معاملها ١ هي الأساس الفعليّ.
    await db().insert(s.products).values({ id: 6, name: "مستورد قديم" });
    await db().insert(s.productVariants).values({ id: 6, productId: 6, sku: "LEG-6", costPrice: "100" });
    await db().insert(s.productUnits).values([
      { id: 60, variantId: 6, unitName: "قطعة", conversionFactor: "1", isBaseUnit: false, barcode: "BC-LEG-P" },
      { id: 61, variantId: 6, unitName: "درزن", conversionFactor: "12", isBaseUnit: false, barcode: "BC-LEG-D" },
    ]);
    await db().insert(s.branchStock).values({ variantId: 6, branchId: 1, quantity: 24 });
    await expect(
      updateProductWithVariants(
        { productId: 6, unitTemplate: [{ unitName: "درزن", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] }], variants: [{ id: 6, sku: "LEG-6", costPrice: "100", unitBarcodes: { درزن: "BC-LEG-D" } }] },
        actor,
      ),
    ).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2 (Codex جولة٦ P2): اسمُ أساسٍ مكرّرٌ (نشطٌ + معطَّلٌ بنفس الاسم) ⇒ إبقاؤه يُرفض (المُحدِّث غير المرتَّب قد يُعطّل الحاليّ)", async () => {
    // صفٌّ معطَّلٌ تاريخيٌّ اسمه «قطعة» بجانب الأساس النشط «قطعة» (id=1). find غير المرتَّب في upsertVariantUnits
    // قد يختار المعطَّل فيُعيد تفعيله ويُعطّل id=1 ⇒ تتدلّى مراجعه. الحارس يرفض الالتباس.
    await db().insert(s.productUnits).values({ id: 90, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, isActive: false });
    await expect(
      updateProductWithVariants(
        { productId: 1, name: "دفتر", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "550", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
        actor,
      ),
    ).rejects.toThrow(/تبديل وحدة الأساس/);
  });

  it("#2 (Codex جولة٧ P1): المسار الحامل للمعرّف — معرّف وحدةٍ مكرّرٌ في الطلب ⇒ يُرفض (يمنع كتابةً مزدوجةً تُفقِد الأساس)", async () => {
    await expect(
      updateProduct(
        {
          productId: 1,
          name: "دفتر",
          variants: [
            {
              id: 1,
              sku: "NB-100",
              costPrice: "550",
              units: [
                { id: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
                { id: 1, unitName: "قطعة-مكرّر", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
              ],
            },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/معرّف وحدةٍ مكرّر/);
  });

  it("#2 (Codex جولة٧ P1): مسار القالب — اسم وحدةٍ مكرّرٌ في القالب ⇒ يُرفض", async () => {
    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          name: "دفتر",
          unitTemplate: [
            { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
            { unitName: "قطعة", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
          ],
          variants: [{ id: 1, sku: "NB-100", costPrice: "550", unitBarcodes: {} }],
        },
        actor,
      ),
    ).rejects.toThrow(/اسم وحدةٍ مكرّر/);
  });

  it("#2 (Codex جولة٨ P1): المسار الحامل للمعرّف — وحدةٌ بمعرّفٍ يخصّ متغيّراً آخر ⇒ يُرفض (لا تعطيل أساسٍ أجنبيّ)", async () => {
    // id=3 يخصّ المتغيّر 2 (قلم حبر). تمريره ضمن وحدات المتغيّر 1 كان يُحدِّثه بالمعرّف فيُعطّل أساسه.
    await expect(
      updateProduct(
        {
          productId: 1,
          name: "دفتر",
          variants: [
            {
              id: 1,
              sku: "NB-100",
              costPrice: "550",
              units: [
                { id: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
                { id: 3, unitName: "دخيل", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
              ],
            },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/لا تخصّه/);
  });

  it("#2 (Codex جولة٨ P2): متغيّرٌ بأكثر من وحدة أساسٍ نشطةٍ متساويةِ الأولويّة (شاذّ) ⇒ أيّ تعديلٍ يُرفض", async () => {
    await db().update(s.productUnits).set({ isBaseUnit: true }).where(eq(s.productUnits.id, 2)); // درزن أيضاً أساسٌ نشط
    await expect(
      updateProductWithVariants(
        { productId: 1, name: "دفتر", unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "550", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
        actor,
      ),
    ).rejects.toThrow(/أكثر من وحدة أساس/);
  });

  it("#2 (Codex جولة٨ P1): متغيّرٌ برصيدٍ بلا أيّ وحدة (يتيمٌ/استيرادٌ ناقص) ⇒ تعيين أساسٍ أوّل مرّة يُرفض", async () => {
    await db().insert(s.products).values({ id: 7, name: "يتيم" });
    await db().insert(s.productVariants).values({ id: 7, productId: 7, sku: "ORPH-7", costPrice: "100" });
    await db().insert(s.branchStock).values({ variantId: 7, branchId: 1, quantity: 10 }); // رصيدٌ بلا وحدات
    await expect(
      updateProductWithVariants(
        { productId: 7, unitTemplate: [{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "500.00" }] }], variants: [{ id: 7, sku: "ORPH-7", costPrice: "100", unitBarcodes: {} }] },
        actor,
      ),
    ).rejects.toThrow(/تعيين الأساس/);
  });

  it("إضافة متغيّر جديد (بلا id) ⇒ صفّ جديد + added=1، والقديم يبقى كما هو", async () => {
    const r = await updateProductWithVariants(
      {
        productId: 1,
        unitTemplate: baseTemplate(),
        variants: [
          { id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } },
          { sku: "NB-100-RED", color: "أحمر", costPrice: "520", unitBarcodes: { قطعة: "BC-PIECE-RED", درزن: "BC-DOZEN-RED" } },
        ],
      },
      actor,
    );
    expect(r.added).toBe(1);
    const rows = await db().select().from(s.productVariants).where(eq(s.productVariants.productId, 1));
    expect(rows).toHaveLength(2);
    const redVariant = rows.find((v) => v.sku === "NB-100-RED")!;
    expect(redVariant.color).toBe("أحمر");
    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, Number(redVariant.id)));
    expect(units).toHaveLength(2);
  });

  it("سعر خاص (baseRetail) لمتغيّر واحد يَجُبّ سعر مفرد وحدة الأساس فقط، والجملة تتبع القالب", async () => {
    await updateProductWithVariants(
      {
        productId: 1,
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", baseRetail: "1200.00", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    const baseUnit = (await db().select().from(s.productUnits).where(and(eq(s.productUnits.variantId, 1), eq(s.productUnits.isBaseUnit, true))))[0];
    const prices = await db().select().from(s.productPrices).where(eq(s.productPrices.productUnitId, Number(baseUnit.id)));
    const retail = prices.find((p) => p.priceTier === "RETAIL")!;
    const wholesale = prices.find((p) => p.priceTier === "WHOLESALE")!;
    expect(retail.price).toBe("1200.00");
    expect(wholesale.price).toBe("900.00"); // من القالب — غير مُتأثّر بـbaseRetail override
  });

  it("سعر الحكومي (GOVERNMENT) يُقرأ في القالب ويبقى بعد جولة حفظ تُعيد إرساله (تصحيح فقد صامت)", async () => {
    // أضِف سعراً حكوميّاً لوحدة الأساس (قطعة) لمنتج ١.
    await db().insert(s.productPrices).values({ productUnitId: 1, priceTier: "GOVERNMENT", price: "800.00" });

    // (١) القراءة تُظهره في القالب (كان محجوباً قبل التصحيح ⇒ يُمحى صامتاً عند الحفظ).
    const p = await getProductForVariantEdit(1);
    const baseTmpl = p!.unitTemplate.find((u) => u.isBaseUnit)!;
    expect(baseTmpl.government).toBe("800.00");

    // (٢) جولة حفظ تُعيد إرسال الأسعار الثلاثة (كما يفعل نموذج التحرير المبسّط) ⇒ الحكومي يبقى.
    await updateProductWithVariants(
      {
        productId: 1,
        unitTemplate: [
          {
            unitName: "قطعة", conversionFactor: "1", isBaseUnit: true,
            prices: [
              { priceTier: "RETAIL" as const, price: baseTmpl.retail },
              { priceTier: "WHOLESALE" as const, price: baseTmpl.wholesale },
              { priceTier: "GOVERNMENT" as const, price: baseTmpl.government },
            ],
          },
          { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
        ],
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    const baseUnit = (await db().select().from(s.productUnits).where(and(eq(s.productUnits.variantId, 1), eq(s.productUnits.isBaseUnit, true))))[0];
    const prices = await db().select().from(s.productPrices).where(eq(s.productPrices.productUnitId, Number(baseUnit.id)));
    expect(prices.find((pr) => pr.priceTier === "GOVERNMENT")?.price).toBe("800.00");
  });

  it("وحدة تُحذَف من القالب ⇒ تُعطَّل (isActive=false) لا تُحذَف فعلياً", async () => {
    await updateProductWithVariants(
      {
        productId: 1,
        // القالب الجديد بلا «درزن» — يجب أن تبقى الوحدة موجودة لكن معطّلة.
        unitTemplate: [{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL", price: "1000.00" }] }],
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1" } }],
      },
      actor,
    );
    const dozenUnit = (await db().select().from(s.productUnits).where(eq(s.productUnits.id, 2)))[0];
    expect(dozenUnit).toBeTruthy(); // لم يُحذَف
    expect(dozenUnit.isActive).toBe(false);
  });

  it("تعطيل متغيّر (isActive:false) يُحفَظ في DB", async () => {
    await updateProductWithVariants(
      {
        productId: 1,
        isActive: true,
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", isActive: false, unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    const v = (await db().select().from(s.productVariants).where(eq(s.productVariants.id, 1)))[0];
    expect(v.isActive).toBe(false);
  });

  it("صورة اللون القديمة: تُترَك بلا مساس عند image=undefined ويمكن إزالتها صراحةً", async () => {
    await db().insert(s.productImages).values({
      productId: 1,
      variantId: 1,
      url: "data:image/png;base64,AAA",
      origin: "MANUAL",
      reviewStatus: "APPROVED",
    });
    let imgs = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(imgs).toHaveLength(1);
    expect(imgs[0].url).toBe("data:image/png;base64,AAA");

    // image=undefined (الحقل غائب) ⇒ لا يُمَسّ.
    await updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    );
    imgs = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(imgs).toHaveLength(1);

    // image=null ⇒ تُزال.
    await updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", image: null, unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    );
    imgs = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(imgs).toHaveLength(0);
  });

  it("صورة اللون: الاستبدال المباشر يُرفض ويحافظ صفّ الاستوديو ومفاتيح R2", async () => {
    const [job] = await db().insert(s.productImageJobs).values({ productId: 1, mode: "FLATTEN", status: "APPROVED" }).$returningId();
    await db().insert(s.productImages).values({
      productId: 1,
      variantId: 1,
      url: "data:image/png;base64,AAA",
      objectKey: "single/studio/candidate/old.webp",
      originalKey: "single/studio/original/old.webp",
      contentHash: "a".repeat(64),
      thumbDataUrl: "data:image/webp;base64,OLD-THUMB",
      mime: "image/webp",
      width: 320,
      height: 160,
      bytes: 99,
      publishedStudioJobId: Number(job.id),
      origin: "STUDIO_FREE",
      reviewStatus: "APPROVED",
    });
    const before = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(before).toHaveLength(1);
    const id0 = before[0].id;

    await expect(updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "NB-100", costPrice: "500", image: "data:image/png;base64,BBB", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    )).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const after = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(id0);
    expect(after[0].url).toBe("data:image/png;base64,AAA");
    expect(after[0].objectKey).toBe("single/studio/candidate/old.webp");
    expect(after[0].originalKey).toBe("single/studio/original/old.webp");
    expect(after[0].contentHash).toBe("a".repeat(64));
    expect(after[0].publishedStudioJobId).toBe(Number(job.id));
    expect(after[0].origin).toBe("STUDIO_FREE");
  });

  it("رفض: باركود مكرّر بين متغيّرين داخل نفس الحمولة ⇒ CONFLICT، ولا شيء يتغيّر (rollback)", async () => {
    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          unitTemplate: baseTemplate(),
          variants: [
            { id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "DUPE", درزن: "BC-DOZEN-1" } },
            { sku: "NB-100-RED", costPrice: "520", unitBarcodes: { قطعة: "DUPE", درزن: "X" } },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/مكرّر داخل المنتج/);
    const rows = await db().select().from(s.productVariants).where(eq(s.productVariants.productId, 1));
    expect(rows).toHaveLength(1); // لم يُضَف المتغيّر الثاني
  });

  it("رفض: باركود مُستخدَم في منتج آخر ⇒ CONFLICT", async () => {
    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          unitTemplate: baseTemplate(),
          variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PEN-2", درزن: "BC-DOZEN-1" } }],
        },
        actor,
      ),
    ).rejects.toThrow(/مُستخدَم في/);
  });

  it("رفض: SKU مكرّر داخل نفس الحمولة ⇒ CONFLICT", async () => {
    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          unitTemplate: baseTemplate(),
          variants: [
            { id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } },
            { sku: "NB-100", costPrice: "520", unitBarcodes: { قطعة: "Y1", درزن: "Y2" } },
          ],
        },
        actor,
      ),
    ).rejects.toThrow(/مكرّر بين المتغيّرات/);
  });

  it("يسمح بتكرار SKU بين منتجات مختلفة لأن اللون/القياس ليسا هوية عالمية", async () => {
    await updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "PEN-2", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }] },
      actor,
    );
    const rows = await db().select().from(s.productVariants).where(eq(s.productVariants.sku, "PEN-2"));
    expect(rows.map((r) => Number(r.productId)).sort()).toEqual([1, 2]);
  });

  it("رفض: منتج غير موجود ⇒ NOT_FOUND", async () => {
    await expect(
      updateProductWithVariants({ productId: 999999, unitTemplate: baseTemplate(), variants: [{ sku: "X-1", costPrice: "1", unitBarcodes: {} }] }, actor),
    ).rejects.toThrow(/المنتج غير موجود/);
    // م٦ (D5): الرسالةُ صارت من الحارس المشترك — المساران (القالب والمعرّف) يرميانها منه لا كلٌّ بيده.
    await expect(withTx((tx) => loadProductForUpdateOrThrow(tx, 999999))).rejects.toThrow(/المنتج غير موجود/);
  });

  it("رفض: بلا متغيّرات ⇒ BAD_REQUEST", async () => {
    await expect(updateProductWithVariants({ productId: 1, unitTemplate: baseTemplate(), variants: [] }, actor)).rejects.toThrow(
      /متغيّراً واحداً على الأقل/,
    );
  });

  it("رفض: صفر أو أكثر من وحدة أساس في القالب ⇒ BAD_REQUEST", async () => {
    const noBase = [{ unitName: "قطعة", conversionFactor: "1", isBaseUnit: false, prices: [] }];
    await expect(
      updateProductWithVariants({ productId: 1, unitTemplate: noBase, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: {} }] }, actor),
    ).rejects.toThrow(/وحدة أساس واحدة فقط/);

    const twoBase = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [] },
      { unitName: "علبة", conversionFactor: "10", isBaseUnit: true, prices: [] },
    ];
    await expect(
      updateProductWithVariants({ productId: 1, unitTemplate: twoBase, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: {} }] }, actor),
    ).rejects.toThrow(/وحدة أساس واحدة فقط/);
  });

  it("رفض: اسم وحدة فارغ في القالب ⇒ BAD_REQUEST", async () => {
    const badTemplate = [{ unitName: "  ", conversionFactor: "1", isBaseUnit: true, prices: [] }];
    await expect(
      updateProductWithVariants({ productId: 1, unitTemplate: badTemplate, variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: {} }] }, actor),
    ).rejects.toThrow(/كل وحدة في القالب تحتاج اسماً/);
  });

  it("رفض: SKU فارغ لمتغيّر ⇒ BAD_REQUEST", async () => {
    await expect(
      updateProductWithVariants({ productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 1, sku: "  ", costPrice: "500", unitBarcodes: {} }] }, actor),
    ).rejects.toThrow(/كل متغيّر يحتاج SKU/);
  });

  it("رفض: معرّف متغيّر لا يخصّ هذا المنتج ⇒ BAD_REQUEST", async () => {
    // sku مغاير كي لا يتقدّم فحص تكرار SKU على فحص الملكية (assertEditUniqueness يُنفَّذ أولاً).
    await expect(
      updateProductWithVariants(
        { productId: 1, unitTemplate: baseTemplate(), variants: [{ id: 2, sku: "NB-100-OWNCHECK", costPrice: "500", unitBarcodes: {} }] },
        actor,
      ),
    ).rejects.toThrow(/لا يخصّ هذا المنتج/);
  });

  it("الاسم الصريح (name) يَجُبّ تركيب productType/brand/modelName", async () => {
    await updateProductWithVariants(
      {
        productId: 1,
        name: "الاسم الصريح",
        productType: "نوع",
        brand: "ماركة",
        modelName: "موديل",
        unitTemplate: baseTemplate(),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    const prod = (await db().select().from(s.products).where(eq(s.products.id, 1)))[0];
    expect(prod.name).toBe("الاسم الصريح");
  });
});

describe("product-image-edit — صور المنتج العامّة (variantId=NULL)", () => {
  // متغيّرٌ ثابت يمرّ فحوص التعديل دون لمس صورة اللون (image=undefined).
  const baseVariant = () => [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }];
  const productImgs = () =>
    db().select().from(s.productImages).where(and(eq(s.productImages.productId, 1), isNull(s.productImages.variantId)));

  it("القراءة: getProductForVariantEdit يُعيد صور المنتج العامّة فقط (لا صور الألوان)", async () => {
    await db().insert(s.productImages).values([
      { productId: 1, variantId: null, url: "data:image/png;base64,PROD1", isPrimary: true, sortOrder: 0 },
      { productId: 1, variantId: null, url: "data:image/png;base64,PROD2", isPrimary: false, sortOrder: 1 },
      { productId: 1, variantId: 1, url: "data:image/png;base64,VARIANT", isPrimary: false, sortOrder: 0 }, // صورة لون — تُستثنى
    ]);
    const p = await getProductForVariantEdit(1);
    expect(p!.images).toHaveLength(2);
    expect(p!.images.map((i) => i.url)).toEqual(["data:image/png;base64,PROD1", "data:image/png;base64,PROD2"]);
    expect(p!.images[0].isPrimary).toBe(true);
    // صورة اللون تظهر في variants[0].image لا في images العامّة.
    expect(p!.variants[0].image).toBe("data:image/png;base64,VARIANT");
  });

  it("images=undefined ⇒ صور المنتج لا تُمَسّ", async () => {
    await db().insert(s.productImages).values({ productId: 1, variantId: null, url: "data:image/png;base64,KEEP", isPrimary: true, sortOrder: 0 });
    await updateProductWithVariants({ productId: 1, unitTemplate: baseTemplate(), variants: baseVariant() }, actor); // بلا images
    const imgs = await productImgs();
    expect(imgs).toHaveLength(1);
    expect(imgs[0].url).toBe("data:image/png;base64,KEEP");
  });

  it("صورة جديدة (بلا id) ⇒ تُرفض خارج Product Studio ولا يُدرَج صف", async () => {
    await expect(updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [{ url: "data:image/png;base64,NEW", isPrimary: true, sortOrder: 0 }] },
      actor,
    )).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await productImgs()).toHaveLength(0);
  });

  it("صورة قائمة بمعرّفها بلا url ⇒ تُصان بايتاتها ويصون id (لا حذف+إدراج ⇒ لا تتدلّى روابط /api/img)", async () => {
    await db().insert(s.productImages).values({
      id: 100,
      productId: 1,
      variantId: null,
      url: "/api/img/product/100?v=keep",
      objectKey: "single/studio/candidate/keep.webp",
      contentHash: "c".repeat(64),
      mime: "image/webp",
      isPrimary: true,
      sortOrder: 0,
    });
    await updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [{ id: 100, isPrimary: true, sortOrder: 0 }] },
      actor,
    );
    const imgs = await productImgs();
    expect(imgs).toHaveLength(1);
    expect(Number(imgs[0].id)).toBe(100); // id ثابت
    expect(imgs[0].url).toBe("/api/img/product/100?v=keep"); // بايتات مصونة (لم تُرسَل ⇒ لم تُكتَب)
    expect(imgs[0].objectKey).toBe("single/studio/candidate/keep.webp");
    expect(imgs[0].contentHash).toBe("c".repeat(64));
  });

  it("صورة قائمة بمعرّفها + url جديد ⇒ تُرفض وتبقى مفاتيح R2 وبيانات المراجعة", async () => {
    const [job] = await db().insert(s.productImageJobs).values({ productId: 1, mode: "AI", status: "APPROVED" }).$returningId();
    await db().insert(s.productImages).values({
      id: 101,
      productId: 1,
      variantId: null,
      url: "/api/img/product/101?v=old",
      isPrimary: true,
      sortOrder: 0,
      objectKey: "single/studio/candidate/old.webp",
      originalKey: "single/studio/original/old.webp",
      contentHash: "b".repeat(64),
      thumbDataUrl: "data:image/webp;base64,OLD-THUMB",
      mime: "image/webp",
      width: 320,
      height: 160,
      bytes: 100,
      publishedStudioJobId: Number(job.id),
      origin: "STUDIO_AI",
    });
    await expect(updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [{ id: 101, url: "data:image/png;base64,FRESH", isPrimary: true, sortOrder: 0 }] },
      actor,
    )).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const imgs = await productImgs();
    expect(imgs).toHaveLength(1);
    expect(Number(imgs[0].id)).toBe(101);
    expect(imgs[0].url).toBe("/api/img/product/101?v=old");
    expect(imgs[0].objectKey).toBe("single/studio/candidate/old.webp");
    expect(imgs[0].originalKey).toBe("single/studio/original/old.webp");
    expect(imgs[0].contentHash).toBe("b".repeat(64));
    expect(imgs[0].publishedStudioJobId).toBe(Number(job.id));
    expect(imgs[0].origin).toBe("STUDIO_AI");
  });

  it("صورة قائمة غير مذكورة في الحمولة ⇒ تُحذَف", async () => {
    await db().insert(s.productImages).values([
      { id: 102, productId: 1, variantId: null, url: "data:image/png;base64,A", isPrimary: true, sortOrder: 0 },
      { id: 103, productId: 1, variantId: null, url: "data:image/png;base64,B", isPrimary: false, sortOrder: 1 },
    ]);
    await updateProductWithVariants( // نُبقي 102 فقط
      { productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [{ id: 102, isPrimary: true, sortOrder: 0 }] },
      actor,
    );
    const imgs = await productImgs();
    expect(imgs.map((i) => Number(i.id))).toEqual([102]);
  });

  it("images=[] ⇒ تُحذَف كل صور المنتج العامّة، وصورة اللون (variantId مضبوط) تبقى دون مساس", async () => {
    await db().insert(s.productImages).values([
      { id: 104, productId: 1, variantId: null, url: "data:image/png;base64,P", isPrimary: true, sortOrder: 0 },
      { id: 105, productId: 1, variantId: 1, url: "data:image/png;base64,V", isPrimary: false, sortOrder: 0 }, // صورة لون
    ]);
    await updateProductWithVariants({ productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [] }, actor);
    expect(await productImgs()).toHaveLength(0); // العامّة حُذفت
    const variantImgs = await db().select().from(s.productImages).where(eq(s.productImages.variantId, 1));
    expect(variantImgs).toHaveLength(1); // صورة اللون لم تُمَسّ
  });

  it("لا رئيسية مُعلَّمة على صور قائمة ⇒ الأولى رئيسيّة بلا إعادة كتابة بايتات", async () => {
    await db().insert(s.productImages).values([
      { id: 110, productId: 1, variantId: null, url: "data:image/png;base64,X", sortOrder: 0 },
      { id: 111, productId: 1, variantId: null, url: "data:image/png;base64,Y", sortOrder: 1 },
    ]);
    await updateProductWithVariants(
      {
        productId: 1,
        unitTemplate: baseTemplate(),
        variants: baseVariant(),
        images: [
          { id: 110, sortOrder: 0 },
          { id: 111, sortOrder: 1 },
        ],
      },
      actor,
    );
    const imgs = (await productImgs()).sort((a, b) => a.sortOrder - b.sortOrder);
    expect(imgs).toHaveLength(2);
    expect(imgs[0].isPrimary).toBe(true);
    expect(imgs[1].isPrimary).toBe(false);
  });

  it("id لا يخصّ هذا المنتج مع url جديد ⇒ يُرفض ولا يُعدَّل الأجنبي ولا يُدرَج محليّاً", async () => {
    // صورة تخصّ المنتج ٢.
    await db().insert(s.productImages).values({ id: 200, productId: 2, variantId: null, url: "data:image/png;base64,OTHER", isPrimary: true, sortOrder: 0 });
    await expect(updateProductWithVariants(
      { productId: 1, unitTemplate: baseTemplate(), variants: baseVariant(), images: [{ id: 200, url: "data:image/png;base64,HIJACK", isPrimary: true, sortOrder: 0 }] },
      actor,
    )).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const other = (await db().select().from(s.productImages).where(eq(s.productImages.id, 200)))[0];
    expect(other.url).toBe("data:image/png;base64,OTHER"); // لم يُمَسّ صفّ المنتج ٢
    expect(Number(other.productId)).toBe(2);
    expect(await productImgs()).toHaveLength(0);
  });
});

describe("تطبيع معامل التحويل — تعديل متعدّد الوحدات (حاصر: decimal(15,4) مقابل حارس العدد الصحيح)", () => {
  it("القراءة تُطبّع «12.0000» ⇒ «12» و«1.0000» ⇒ «1»", async () => {
    // العمود decimal(15,4) يُخزّن «12» كـ«12.0000»؛ التطبيع يمنع رفض assertValidUnitFactors عند إعادة الإرسال.
    const p = await getProductForVariantEdit(1);
    const dozen = p!.unitTemplate.find((u) => u.unitName === "درزن")!;
    const piece = p!.unitTemplate.find((u) => u.unitName === "قطعة")!;
    expect(dozen.conversionFactor).toBe("12");
    expect(piece.conversionFactor).toBe("1");
  });

  it("regression: حفظٌ يُعيد إرسال القالب المقروء (كما يفعل النموذج بلا لمس حقل المعامل) لا يُرفَض", async () => {
    // قبل التطبيع كان p.unitTemplate يحمل «12.0000» فيرفضه الحارس ⇒ تعذّر حفظ أيّ تعديل (اسم/سعر/صورة)
    // على منتجٍ بوحدةٍ أكبر. نحاكي مسار النموذج: اقرأ ثم احفظ القالب كما هو.
    const p = await getProductForVariantEdit(1);
    await updateProductWithVariants(
      {
        productId: 1,
        name: p!.name,
        unitTemplate: p!.unitTemplate.map((u) => ({
          unitName: u.unitName,
          conversionFactor: u.isBaseUnit ? "1" : u.conversionFactor, // النموذج يُثبّت الأساس «1»
          isBaseUnit: u.isBaseUnit,
          prices: [
            ...(u.retail ? [{ priceTier: "RETAIL" as const, price: u.retail }] : []),
            ...(u.wholesale ? [{ priceTier: "WHOLESALE" as const, price: u.wholesale }] : []),
            ...(u.government ? [{ priceTier: "GOVERNMENT" as const, price: u.government }] : []),
          ],
        })),
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    const rows = await db().select().from(s.productVariants).where(eq(s.productVariants.productId, 1));
    expect(rows).toHaveLength(1); // نجح الحفظ (لولا التطبيع لرُفِض بـ«معامل التحويل… عدد صحيح موجب»)
  });

  it("⭐ تعديل معامل تحويل وحدة فرعية لصنف في جلسة جرد نشطة ⇒ يُرفض بحارس حماية المعاملات", async () => {
    // إنشاء جلسة جرد نشطة على الصنف 1
    const [sessRes] = await db().insert(s.stocktakeSessions).values({
      code: "STK-ACTIVE-1",
      name: "جلسة اختبار 1",
      branchId: 1,
      status: "COUNTING",
      countMethod: "FREE",
      dupPolicy: "VERIFY",
      scopeType: "MANUAL",
      createdBy: 1,
    });
    const sessionId = Number(sessRes.insertId);
    const [assignRes] = await db().insert(s.stocktakeAssignments).values({
      sessionId,
      name: "عامل اختبار 1",
      method: "PIN",
    });
    const assignmentId = Number(assignRes.insertId);
    await db().insert(s.stocktakeItems).values({
      sessionId,
      assignmentId,
      variantId: 1,
      branchId: 1,
      expectedQty: 10,
      unitCost: "500",
    });

    // محاولة تغيير معامل الدرزن من 12 إلى 24
    const modifiedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "درزن", conversionFactor: "24", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];

    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          name: "دفتر ١٠٠ ورقة",
          unitTemplate: modifiedTemplate,
          variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
        },
        actor,
      ),
    ).rejects.toThrow(/جلسة جرد نشطة/);
  });

  it("⭐ تعديل السعر أو الاسم فقط لصنف في جلسة جرد نشطة دون لمس معامل التحويل ⇒ ينجح", async () => {
    // إنشاء جلسة جرد نشطة على الصنف 1
    const [sessRes] = await db().insert(s.stocktakeSessions).values({
      code: "STK-ACTIVE-2",
      name: "جلسة اختبار 2",
      branchId: 1,
      status: "COUNTING",
      countMethod: "FREE",
      dupPolicy: "VERIFY",
      scopeType: "MANUAL",
      createdBy: 1,
    });
    const sessionId = Number(sessRes.insertId);
    const [assignRes] = await db().insert(s.stocktakeAssignments).values({
      sessionId,
      name: "عامل اختبار 2",
      method: "PIN",
    });
    const assignmentId = Number(assignRes.insertId);
    await db().insert(s.stocktakeItems).values({
      sessionId,
      assignmentId,
      variantId: 1,
      branchId: 1,
      expectedQty: 10,
      unitCost: "500",
    });

    // تعديل السعر فقط والاسم مع الإبقاء على نفس المعامل (12)
    const sameFactorTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1200.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "13000.00" }] },
    ];

    const res = await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ١٠٠ ورقة - معدل الاسم",
        unitTemplate: sameFactorTemplate,
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );
    expect(res).toBeTruthy();
  });

  it("⭐ إعادة تسمية أي وحدة أثناء جلسة جرد نشطة ⇒ يُرفض بحارس تجميد الهيكل (Codex P2)", async () => {
    const [sessRes] = await db().insert(s.stocktakeSessions).values({
      code: "STK-ACTIVE-RENAME",
      name: "جلسة اختبار إعادة تسمية",
      branchId: 1,
      status: "COUNTING",
      countMethod: "FREE",
      dupPolicy: "VERIFY",
      scopeType: "MANUAL",
      createdBy: 1,
    });
    const sessionId = Number(sessRes.insertId);
    const [assignRes] = await db().insert(s.stocktakeAssignments).values({
      sessionId,
      name: "عامل اختبار 3",
      method: "PIN",
    });
    const assignmentId = Number(assignRes.insertId);
    await db().insert(s.stocktakeItems).values({
      sessionId,
      assignmentId,
      variantId: 1,
      branchId: 1,
      expectedQty: 10,
      unitCost: "500",
    });

    // إعادة تسمية وحدة الدرزن إلى «دزينة» بنفس المعامل (12)
    const renamedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "دزينة", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];

    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          name: "دفتر ١٠٠ ورقة",
          unitTemplate: renamedTemplate,
          variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", دزينة: "BC-DOZEN-1" } }],
        },
        actor,
      ),
    ).rejects.toThrow(/جلسة جرد نشطة/);
  });

  it("⭐ حذف أو إضافة وحدة أثناء جلسة جرد نشطة ⇒ يُرفض بحارس تجميد الهيكل (Codex P2)", async () => {
    const [sessRes] = await db().insert(s.stocktakeSessions).values({
      code: "STK-ACTIVE-DROP",
      name: "جلسة اختبار حذف وحدة",
      branchId: 1,
      status: "COUNTING",
      countMethod: "FREE",
      dupPolicy: "VERIFY",
      scopeType: "MANUAL",
      createdBy: 1,
    });
    const sessionId = Number(sessRes.insertId);
    const [assignRes] = await db().insert(s.stocktakeAssignments).values({
      sessionId,
      name: "عامل اختبار 4",
      method: "PIN",
    });
    const assignmentId = Number(assignRes.insertId);
    await db().insert(s.stocktakeItems).values({
      sessionId,
      assignmentId,
      variantId: 1,
      branchId: 1,
      expectedQty: 10,
      unitCost: "500",
    });

    // محاولة حذف وحدة الدرزن والإبقاء على القطعة فقط
    const droppedTemplate = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
    ];

    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          name: "دفتر ١٠٠ ورقة",
          unitTemplate: droppedTemplate,
          variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1" } }],
        },
        actor,
      ),
    ).rejects.toThrow(/جلسة جرد نشطة/);
  });

  it("⭐ تعديل باركود أي وحدة أثناء جلسة جرد نشطة ⇒ يُرفض بحارس تجميد الهيكل", async () => {
    const [sessRes] = await db().insert(s.stocktakeSessions).values({
      code: "STK-ACTIVE-BARCODE",
      name: "جلسة اختبار تعديل باركود وحدة",
      branchId: 1,
      status: "COUNTING",
      countMethod: "FREE",
      dupPolicy: "VERIFY",
      scopeType: "MANUAL",
      createdBy: 1,
    });
    const sessionId = Number(sessRes.insertId);
    const [assignRes] = await db().insert(s.stocktakeAssignments).values({
      sessionId,
      name: "عامل اختبار 5",
      method: "PIN",
    });
    const assignmentId = Number(assignRes.insertId);
    await db().insert(s.stocktakeItems).values({
      sessionId,
      assignmentId,
      variantId: 1,
      branchId: 1,
      expectedQty: 10,
      unitCost: "500",
    });

    // نفس الوحدات والمعاملات والأساس ولكن مع تغيير باركود وحدة الدرزن
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1000.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "11000.00" }] },
    ];

    await expect(
      updateProductWithVariants(
        {
          productId: 1,
          name: "دفتر ١٠٠ ورقة",
          unitTemplate: template,
          variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-NEW-BARCODE" } }],
        },
        actor,
      ),
    ).rejects.toThrow(/جلسة جرد نشطة/);
  });

  it("⭐ تبادل باركودات بين وحدة الأساس ووحدة فرعية ⇒ كلا الباركودين يُحفظان دون فقدان أي منهما أو تحويله إلى NULL", async () => {
    // منتج 10: متغيّر 10 بوحدة أساس (قطعة) ووحدة فرعية (درزن)
    await db().insert(s.products).values({ id: 10, name: "قلم حبر جاف", productType: "قرطاسية" });
    await db().insert(s.productVariants).values({ id: 10, productId: 10, sku: "PEN-10", costPrice: "100" });
    await db().insert(s.productUnits).values([
      { id: 101, variantId: 10, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, barcode: "BC-PEN-PIECE" },
      { id: 102, variantId: 10, unitName: "درزن", conversionFactor: "12", isBaseUnit: false, barcode: "BC-PEN-DOZEN" },
    ]);

    // تبادل الباركودات: قطعة تأخذ BC-PEN-DOZEN ودرزن تأخذ BC-PEN-PIECE
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "200.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "2200.00" }] },
    ];

    await updateProductWithVariants(
      {
        productId: 10,
        name: "قلم حبر جاف",
        unitTemplate: template,
        variants: [{ id: 10, sku: "PEN-10", costPrice: "100", unitBarcodes: { قطعة: "BC-PEN-DOZEN", درزن: "BC-PEN-PIECE" } }],
      },
      actor,
    );

    const units = await db().select().from(s.productUnits).where(eq(s.productUnits.variantId, 10));
    const pieceUnit = units.find((u) => u.unitName === "قطعة");
    const dozenUnit = units.find((u) => u.unitName === "درزن");

    expect(pieceUnit?.barcode).toBe("BC-PEN-DOZEN");
    expect(dozenUnit?.barcode).toBe("BC-PEN-PIECE");
  });

  it("⭐ تزامن عناوين القنوات (posLabel / invoiceLabel / storeTitle / shortTitle) تلقائياً مع الاسم الجديد عند التعديل إذا كانت undefined", async () => {
    // منتج 1 أُنشئ باسم "دفتر ١٠٠ ورقة"
    // نعدّله إلى "دفتر ٢٠٠ ورقة سوبر" دون إرسال posLabel / invoiceLabel / storeTitle / shortTitle
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1500.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "16000.00" }] },
    ];

    await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر ٢٠٠ ورقة سوبر",
        unitTemplate: template,
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );

    const [updated] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(updated.name).toBe("دفتر ٢٠٠ ورقة سوبر");
    expect(updated.posLabel).toBe("دفتر ٢٠٠ ورقة سوبر");
    expect(updated.invoiceLabel).toBe("دفتر ٢٠٠ ورقة سوبر");
    expect(updated.storeTitle).toBe("دفتر ٢٠٠ ورقة سوبر");
    expect(updated.shortTitle).toBe("دفتر ٢٠٠ ورقة سوبر");
  });

  it("⭐ الحفاظ على عناوين القنوات المحدّدة صراحةً عند تعديل الاسم", async () => {
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1500.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "16000.00" }] },
    ];

    await updateProductWithVariants(
      {
        productId: 1,
        name: "دفتر جامعي فاخر",
        posLabel: "دفتر جامعي",
        storeTitle: "دفتر جامعي فاخر للمتجر",
        unitTemplate: template,
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );

    const [updated] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(updated.name).toBe("دفتر جامعي فاخر");
    expect(updated.posLabel).toBe("دفتر جامعي"); // لم يُطمس بالاسم الكامل
    expect(updated.storeTitle).toBe("دفتر جامعي فاخر للمتجر"); // لم يُطمس
    expect(updated.invoiceLabel).toBe("دفتر جامعي فاخر"); // غير محدّد صراحةً ⇒ زُومن مع الاسم الجديد
    expect(updated.shortTitle).toBe("دفتر جامعي فاخر"); // غير محدّد صراحةً ⇒ زُومن مع الاسم الجديد
  });

  it("⭐ (٥/١٢/٢٦) إعادة إرسال العناوين المخزّنة كما هي مع إعادة التسمية ⇒ تتبع الاسم الجديد", async () => {
    // نموذج التعديل يُعيد إرسال posLabel/invoiceLabel المخفيّة كما حُمّلت — كانت تُجمِّد الاسم القديم.
    await db().update(s.products).set({
      name: "طباعة فلكس خرائط 120 سم",
      posLabel: "طباعة فلكس خرائط 120 سم",
      invoiceLabel: "طباعة فلكس خرائط 120 سم",
      storeTitle: "عنوان متجر مخصص",
      shortTitle: null,
    }).where(eq(s.products.id, 1));
    const template = [
      { unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, prices: [{ priceTier: "RETAIL" as const, price: "1500.00" }] },
      { unitName: "درزن", conversionFactor: "12", isBaseUnit: false, prices: [{ priceTier: "RETAIL" as const, price: "16000.00" }] },
    ];

    await updateProductWithVariants(
      {
        productId: 1,
        name: "طباعة خرائط ورق صور 120 سم",
        posLabel: "طباعة فلكس خرائط 120 سم",
        invoiceLabel: "طباعة فلكس خرائط 120 سم",
        storeTitle: "عنوان متجر مخصص",
        shortTitle: null,
        unitTemplate: template,
        variants: [{ id: 1, sku: "NB-100", costPrice: "500", unitBarcodes: { قطعة: "BC-PIECE-1", درزن: "BC-DOZEN-1" } }],
      },
      actor,
    );

    const [updated] = await db().select().from(s.products).where(eq(s.products.id, 1));
    expect(updated.name).toBe("طباعة خرائط ورق صور 120 سم");
    expect(updated.posLabel).toBe("طباعة خرائط ورق صور 120 سم");
    expect(updated.invoiceLabel).toBe("طباعة خرائط ورق صور 120 سم");
    expect(updated.storeTitle).toBe("عنوان متجر مخصص"); // مخصّص لم يساوِ الاسم القديم ⇒ محفوظ
    expect(updated.shortTitle).toBeNull(); // فارغ مُرسَل صراحةً null ⇒ يبقى فارغاً (العرض يرجع إلى name)
  });

  it("⭐ عدم طمس العناوين المخصصة القائمة إذا لم يتغير اسم المنتج", async () => {
    // اضبط أولاً عناوين مخصصة في القاعدة
    await db().update(s.products).set({
      name: "قلم حبر مخصص",
      posLabel: "قلم مخصص",
      storeTitle: "قلم للمتجر",
    }).where(eq(s.products.id, 2));

    // عدّل فقط التكلفة أو وحدات المنتج دون تغيير الاسم
    await updateProduct(
      {
        productId: 2,
        name: "قلم حبر مخصص", // نفس الاسم
        variants: [
          {
            id: 2,
            sku: "PEN-2",
            costPrice: "300",
            units: [{ id: 3, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, barcode: "BC-PEN-2", prices: [] }],
          },
        ],
      },
      actor,
    );

    const [product] = await db().select().from(s.products).where(eq(s.products.id, 2));
    expect(product.posLabel).toBe("قلم مخصص"); // محفوظ ولم يُطمس
    expect(product.storeTitle).toBe("قلم للمتجر"); // محفوظ ولم يُطمس
  });
});
