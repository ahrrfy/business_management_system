/**
 * اختبارات تكامل وصفات الخدمات وأوامر الشغل:
 * 1. استرجاع وصفة المنتج getRecipeForProduct للخدمات والسلع.
 * 2. اشتقاق مواد الوصفة تلقائياً عند إنشاء أمر شغل لخدمة ذات وصفة، ومنع إدراج الخدمة كمادة.
 * 3. الشفاء الذاتي عند بدء التنفيذ startWorkOrder: إزالة سطر الخدمة غير الصالح، واشتقاق مواد الوصفة، وصرف المواد الخام بنجاح.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { createRecipe, getCustomizableRecipeLineOptions, getRecipeForProduct } from "../recipeService";
import { createWorkOrder } from "../workOrder/create";
import { startWorkOrder } from "../workOrder/lifecycle";
import { cancelWorkOrder } from "../workOrder/cancel";
import { setWorkOrderMaterials, setWorkOrderMaterialsInTx } from "../workOrder/materials";
import { withTx } from "../tx";

const TABLES = [
  "idempotencyKeys",
  "accountingEntries",
  "receipts",
  "inventoryMovements",
  "workOrderControlRequests",
  "workOrderEvents",
  "workOrderDesignRevisions",
  "workOrderMaterials",
  "workOrderImages",
  "workOrders",
  "serviceTypes",
  "branchStock",
  "shifts",
  "customers",
  "productPrices",
  "productionRecipeLines",
  "productionRecipes",
  "productionOrders",
  "productUnits",
  "productVariants",
  "products",
  "branches",
  "users",
];

const MGR = { userId: 1, branchId: 1, role: "manager" };

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function reset() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of TABLES) await d.execute(sql.raw(`TRUNCATE TABLE \`${t}\``));
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

async function seed() {
  const d = db();
  await d.insert(s.branches).values({ id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" });
  await d.insert(s.users).values([
    { id: 1, openId: "mgr1", name: "مدير 1", role: "manager", loginMethod: "local", branchId: 1 },
    { id: 2, openId: "tech1", name: "فني 1", role: "print_operator", loginMethod: "local", branchId: 1 },
  ]);
  await d.insert(s.customers).values({ id: 1, name: "زبون تجريبي", defaultPriceTier: "RETAIL", currentBalance: "0" });

  // 1. خدمة طباعة علم (isService = true)
  // 2. مادة خام: قماش علم (isService = false)
  // 3. مادة خام: سارية علم (isService = false)
  await d.insert(s.products).values([
    { id: 10, name: "خدمة طباعة علم مع سارية", isService: true, isActive: true },
    { id: 20, name: "قماش علم خام", isService: false, isActive: true },
    { id: 30, name: "سارية معدنية", isService: false, isActive: true },
    { id: 40, name: "خدمة تصميم خالصة", isService: true, isActive: true },
  ]);

  await d.insert(s.productVariants).values([
    { id: 100, productId: 10, sku: "FLAG-SRV", costPrice: "0.00", isActive: true },
    { id: 200, productId: 20, sku: "FABRIC-RAW", costPrice: "3000.00", isActive: true },
    { id: 300, productId: 30, sku: "POLE-RAW", costPrice: "5000.00", isActive: true },
    { id: 400, productId: 40, sku: "DESIGN-SRV", costPrice: "0.00", isActive: true },
  ]);

  await d.insert(s.productUnits).values([
    { id: 1000, variantId: 100, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, isActive: true },
    { id: 2000, variantId: 200, unitName: "متر", conversionFactor: "1", isBaseUnit: true, isActive: true },
    { id: 3000, variantId: 300, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, isActive: true },
    { id: 4000, variantId: 400, unitName: "عمل", conversionFactor: "1", isBaseUnit: true, isActive: true },
  ]);

  // رصيد مخزني للمواد الخام في الفرع 1
  await d.insert(s.branchStock).values([
    { variantId: 200, branchId: 1, quantity: 100 },
    { variantId: 300, branchId: 1, quantity: 50 },
  ]);
}

describe("خدمات ووصفات أوامر الشغل — اختبارات تكاملية", () => {
  beforeEach(async () => {
    await reset();
    await seed();
  });

  it("getRecipeForProduct يعرض حالة الوصفة والمواد لبطاقة المنتج بدقة", async () => {
    // قبل إنشاء أي وصفة
    const before = await getRecipeForProduct(10);
    expect(before.product.id).toBe(10);
    expect(before.product.isService).toBe(true);
    expect(before.primaryVariantId).toBe(100);
    expect(before.primaryProductUnitId).toBe(1000);
    expect(before.recipe).toBeNull();
    expect(before.allRecipes).toHaveLength(0);

    // إنشاء وصفة للخدمة: 2 متر قماش + 1 سارية
    const created = await createRecipe(
      {
        name: "وصفة طباعة علم مع سارية",
        outputVariantId: 100,
        outputProductUnitId: 1000,
        laborPerOutputBase: "1500.00",
        wasteStdPct: "0.05",
        lines: [
          { inputVariantId: 200, inputProductUnitId: 2000, qtyPerOutputBase: "2.0000" },
          { inputVariantId: 300, inputProductUnitId: 3000, qtyPerOutputBase: "1.0000" },
        ],
      },
      MGR,
    );
    expect(created.recipeId).toBeGreaterThan(0);

    // بعد إنشاء الوصفة: بطاقة المنتج تقرأ الوصفة كاملة بمكوناتها
    const after = await getRecipeForProduct(10);
    expect(after.recipe).not.toBeNull();
    expect(after.recipe?.name).toBe("وصفة طباعة علم مع سارية");
    expect(after.recipe?.lines).toHaveLength(2);
    expect(after.recipe?.lines[0].inputVariantId).toBe(200);
    expect(after.recipe?.lines[0].inputProductName).toBe("قماش علم خام");
    expect(after.recipe?.lines[0].qtyPerOutputBase).toBe("2.0000");
    expect(after.recipe?.lines[1].inputVariantId).toBe(300);
    expect(after.recipe?.lines[1].inputProductName).toBe("سارية معدنية");
    expect(after.recipe?.lines[1].qtyPerOutputBase).toBe("1.0000");
  });

  it("createWorkOrder يشتق تلقائياً مواد الوصفة للخدمة ويمنع إدراج الخدمة كمادة", async () => {
    // إنشاء الوصفة
    await createRecipe(
      {
        name: "وصفة طباعة علم مع سارية",
        outputVariantId: 100,
        outputProductUnitId: 1000,
        laborPerOutputBase: "1000.00",
        lines: [
          { inputVariantId: 200, inputProductUnitId: 2000, qtyPerOutputBase: "2.0000" },
          { inputVariantId: 300, inputProductUnitId: 3000, qtyPerOutputBase: "1.0000" },
        ],
      },
      MGR,
    );

    // محاكاة إنشاء أمر شغل لكمية 3 أعلام: الواجهة ترسل خطأ صنف الخدمة نفسه في materials
    const woRes = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        title: "طلب 3 أعلام",
        quantity: 3,
        salePrice: "45000.00",
        // حتى لو أرسل العميل صنف الخدمة في المواد، يجب استبعاده تلقائياً
        materials: [{ variantId: 100, baseQuantity: 3 }],
        clientRequestId: randomUUID(),
      },
      MGR,
    );

    expect(woRes.workOrderId).toBeGreaterThan(0);

    // فحص المواد المسجلة في جدول workOrderMaterials
    const savedMaterials = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, woRes.workOrderId));

    // يجب ألا تحتوي المواد على صنف الخدمة 100
    expect(savedMaterials.some((m) => Number(m.variantId) === 100)).toBe(false);

    // يجب أن تحتوي على المواد الخام مشتقة ومضروبة في الكمية (3):
    // قماش: 2 * 3 = 6 متر
    // سارية: 1 * 3 = 3 قطع
    const fabricMat = savedMaterials.find((m) => Number(m.variantId) === 200);
    const poleMat = savedMaterials.find((m) => Number(m.variantId) === 300);

    expect(fabricMat).toBeDefined();
    expect(fabricMat?.baseQuantity).toBe(6);
    expect(poleMat).toBeDefined();
    expect(poleMat?.baseQuantity).toBe(3);
  });

  it("أمر خدمة واحد يثبت خامة 1.5 ويصرفها ثم يعكس لقطته رغم تصحيح الوصفة لاحقاً", async () => {
    const recipe = await createRecipe({
      name: "وصفة علم باستهلاك كسري",
      outputVariantId: 100,
      outputProductUnitId: 1000,
      lines: [
        { inputVariantId: 200, inputProductUnitId: 2000, qtyPerOutputBase: "1.5000" },
        { inputVariantId: 300, inputProductUnitId: 3000, qtyPerOutputBase: "1.0000" },
      ],
    }, MGR);
    const result = await createWorkOrder({
      branchId: 1, customerId: 1, baseVariantId: 100, baseProductUnitId: 1000,
      title: "علم واحد بخامة كسرية", quantity: 1, assignedTo: 2,
      salePrice: "15000.00", clientRequestId: randomUUID(),
    }, MGR);
    const saved = await db().select().from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, result.workOrderId));
    expect(Number(saved.find((row) => Number(row.variantId) === 200)?.baseQuantity)).toBe(1.5);
    await startWorkOrder(result.workOrderId, MGR);
    const [started] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, result.workOrderId));
    expect(started.materialsCost).toBe("9500.00");
    const [consumed] = await db().select().from(s.branchStock)
      .where(and(eq(s.branchStock.variantId, 200), eq(s.branchStock.branchId, 1)));
    expect(Number(consumed.quantity)).toBe(98.5);

    await db().update(s.productionRecipeLines).set({ qtyPerOutputBase: "0.5000" })
      .where(and(eq(s.productionRecipeLines.recipeId, recipe.recipeId), eq(s.productionRecipeLines.inputVariantId, 200)));
    await cancelWorkOrder(result.workOrderId, MGR, {
      expectedVersion: Number(started.version), reason: "إلغاء بعد تغيير وصفة العمليات الجديدة",
      materials: saved.map((row) => ({
        workOrderMaterialId: Number(row.id), returnBase: Number(row.baseQuantity), wasteBase: 0,
      })),
    }, { approvedControlRequestId: 999 });
    const [restored] = await db().select().from(s.branchStock)
      .where(and(eq(s.branchStock.variantId, 200), eq(s.branchStock.branchId, 1)));
    expect(Number(restored.quantity)).toBe(100);
    const moves = await db().select().from(s.inventoryMovements)
      .where(and(eq(s.inventoryMovements.variantId, 200), eq(s.inventoryMovements.referenceId, result.workOrderId)));
    expect(moves.map((row) => Number(row.signedDelta)).sort()).toEqual([-1.5, 1.5]);
  });

  it("رد جزء من خامة كسرية ثم إلغاء الباقي يعيد كامل قيمة الصرف دون هدر وهمي", async () => {
    await db().update(s.productVariants).set({ costPrice: "0.01" }).where(eq(s.productVariants.id, 200));
    await createRecipe({
      name: "خامة كسرية منخفضة القيمة", outputVariantId: 100, outputProductUnitId: 1000,
      lines: [{ inputVariantId: 200, inputProductUnitId: 2000, qtyPerOutputBase: "0.5000" }],
    }, MGR);
    const created = await createWorkOrder({
      branchId: 1, customerId: 1, baseVariantId: 100, baseProductUnitId: 1000,
      title: "قيمة باقية في دفعة الخام", quantity: 1, assignedTo: 2,
      salePrice: "250.00", clientRequestId: randomUUID(),
    }, MGR);
    await startWorkOrder(created.workOrderId, MGR);
    const [started] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, created.workOrderId));
    expect(started.materialsCost).toBe("0.01");
    await withTx((tx) => setWorkOrderMaterialsInTx(tx, {
      workOrderId: created.workOrderId, expectedVersion: Number(started.version),
      reason: "رد جزء من الدفعة دون فقد باقي قيمتها", materials: [{ variantId: 200, baseQuantity: 0.4 }],
    }, MGR, { approvedControlRequestId: 999 }));
    const [edited] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, created.workOrderId));
    await cancelWorkOrder(created.workOrderId, MGR, {
      expectedVersion: Number(edited.version), reason: "إعادة بقية الخامة صالحة كاملة",
      confirmAllMaterialsReturnedUsable: true,
    }, { approvedControlRequestId: 1000 });
    const entries = await db().select().from(s.accountingEntries);
    expect(entries.find((entry) => entry.dedupeKey === `WO-WIP-CANCEL:${created.workOrderId}`)?.cost).toBe("0.01");
    expect(entries.some((entry) => entry.dedupeKey === `WO-WIP-WASTE:${created.workOrderId}`)).toBe(false);
    const [restored] = await db().select().from(s.branchStock)
      .where(and(eq(s.branchStock.variantId, 200), eq(s.branchStock.branchId, 1)));
    expect(Number(restored.quantity)).toBe(100);
  });

  it("تخفيض زيادة كسرية يبقي الحصة الأساسية وقيمتها التاريخية مثبتتين", async () => {
    await db().update(s.productVariants).set({ costPrice: "0.03" }).where(eq(s.productVariants.id, 200));
    const result = await createWorkOrder({
      branchId: 1, customerId: 1, baseVariantId: 200, baseProductUnitId: 2000,
      title: "حصة أساس مع زيادة كسرية", quantity: 1, assignedTo: 2,
      materials: [{ variantId: 200, baseQuantity: 1.5 }],
      salePrice: "250.00", clientRequestId: randomUUID(),
    }, MGR);
    await startWorkOrder(result.workOrderId, MGR);
    const [started] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, result.workOrderId));
    expect(started.materialsCost).toBe("0.05");
    await withTx((tx) => setWorkOrderMaterialsInTx(tx, {
      workOrderId: result.workOrderId, expectedVersion: Number(started.version),
      reason: "إعادة الزيادة مع بقاء الحصة الأساسية", materials: [{ variantId: 200, baseQuantity: 1 }],
    }, MGR, { approvedControlRequestId: 999 }));
    const [remaining] = await db().select().from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, result.workOrderId));
    expect(remaining.isBaseMaterial).toBe(true);
    expect(Number(remaining.baseQuantity)).toBe(1);
    expect(remaining.lineCost).toBe("0.03");
    const [edited] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, result.workOrderId));
    expect(edited.materialsCost).toBe("0.03");
  });

  it("startWorkOrder يشفي ذاتياً الأوامر القائمة التي تحتوي على صنف الخدمة ويصرف المواد الخام", async () => {
    // إنشاء الوصفة
    await createRecipe(
      {
        name: "وصفة طباعة علم مع سارية",
        outputVariantId: 100,
        outputProductUnitId: 1000,
        lines: [
          { inputVariantId: 200, inputProductUnitId: 2000, qtyPerOutputBase: "2.0000" },
          { inputVariantId: 300, inputProductUnitId: 3000, qtyPerOutputBase: "1.0000" },
        ],
      },
      MGR,
    );

    // إنشاء أمر شغل يدوي يحاكي الحالة المعطوبة القديمة: صنف الخدمة 100 موجود في workOrderMaterials
    const [insertedWo] = await db()
      .insert(s.workOrders)
      .values({
        orderNumber: "WO-TEST-5342",
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        baseBaseQuantity: 2,
        title: "أمر شغل معطوب تاريخياً",
        quantity: 2,
        salePrice: "30000.00",
        status: "RECEIVED",
        baseConsumesInventory: false,
      })
      .$returningId();

    const legacyWoId = insertedWo.id;

    // إدراج صنف الخدمة مباشرة في المواد (الحالة القديمة المعطوبة)
    await db().insert(s.workOrderMaterials).values({
      workOrderId: legacyWoId,
      variantId: 100,
      baseQuantity: 2,
      unitCost: "0.00",
    });

    // تنفيذ بدء أمر الشغل startWorkOrder
    const startRes = await startWorkOrder(legacyWoId, MGR);
    expect(startRes.status).toBe("IN_PROGRESS");

    // التحقق من الشفاء الذاتي في قاعدة البيانات:
    // 1. حذف سطر الخدمة 100
    // 2. إدراج سطور القماش والسارية (2 * 2 = 4 متر قماش، 1 * 2 = 2 سارية)
    const currentMaterials = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, legacyWoId));

    expect(currentMaterials.some((m) => Number(m.variantId) === 100)).toBe(false);
    const fabric = currentMaterials.find((m) => Number(m.variantId) === 200);
    const pole = currentMaterials.find((m) => Number(m.variantId) === 300);
    expect(fabric?.baseQuantity).toBe(4);
    expect(pole?.baseQuantity).toBe(2);

    // التحقق من خصم المخزون الحقيقي للمواد الخام:
    // قماش: 100 - 4 = 96
    // سارية: 50 - 2 = 48
    const stockFabric = (
      await db()
        .select()
        .from(s.branchStock)
        .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 200)))
    )[0];
    const stockPole = (
      await db()
        .select()
        .from(s.branchStock)
        .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 300)))
    )[0];

    expect(Number(stockFabric.quantity)).toBe(96);
    expect(Number(stockPole.quantity)).toBe(48);
  });

  it("startWorkOrder لخدمة خالصة بلا وصفة يشفي سطر الخدمة وينتقل لحالة IN_PROGRESS بسلاسة", async () => {
    // خدمة تصميم 400 ليس لها أي وصفة
    const [insertedWo] = await db()
      .insert(s.workOrders)
      .values({
        orderNumber: "WO-TEST-DESIGN-1",
        branchId: 1,
        customerId: 1,
        baseVariantId: 400,
        baseProductUnitId: 4000,
        baseBaseQuantity: 1,
        title: "طلب خدمة تصميم خالصة",
        quantity: 1,
        salePrice: "10000.00",
        status: "RECEIVED",
        baseConsumesInventory: false,
      })
      .$returningId();

    const woId = insertedWo.id;

    // تم إدراج صنف الخدمة في المواد خطأ
    await db().insert(s.workOrderMaterials).values({
      workOrderId: woId,
      variantId: 400,
      baseQuantity: 1,
      unitCost: "0.00",
    });

    // بدء التنفيذ: يشفي السطر ويستمر بلا استهلاك مخزون وبلا أخطاء
    const startRes = await startWorkOrder(woId, MGR);
    expect(startRes.status).toBe("IN_PROGRESS");

    const mats = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, woId));
    expect(mats).toHaveLength(0);
  });

  it("cancelWorkOrder لأمر خدمة قيد التنفيذ يلغيه بسلاسة ولا يعيد أصناف الخدمة للمخزون", async () => {
    // أمر خدمة قيد التنفيذ يحمل سطر خامة قماش 200 وسطر خدمة قديم 100
    const [insertedWo] = await db()
      .insert(s.workOrders)
      .values({
        orderNumber: "WO-TEST-CANCEL-1",
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        baseBaseQuantity: 2,
        title: "طلب خدمة قيد التنفيذ للإلغاء",
        quantity: 2,
        salePrice: "20000.00",
        materialsCost: "5000.00",
        status: "IN_PROGRESS",
        baseConsumesInventory: false,
      })
      .$returningId();

    const woId = insertedWo.id;

    const [matFabric] = await db()
      .insert(s.workOrderMaterials)
      .values({
        workOrderId: woId,
        variantId: 200,
        baseQuantity: 2,
        unitCost: "2500.00",
      })
      .$returningId();

    const [matService] = await db()
      .insert(s.workOrderMaterials)
      .values({
        workOrderId: woId,
        variantId: 100,
        baseQuantity: 2,
        unitCost: "0.00",
      })
      .$returningId();

    // إلغاء الأمر مع تحديد قرار لكل سطر (إعادة القماش، وإعادة سطر الخدمة القديم)
    const cancelRes = await cancelWorkOrder(
      woId,
      MGR,
      {
        expectedVersion: 1,
        reason: "إلغاء بطلب العميل بعد البدء",
        materials: [
          { workOrderMaterialId: matFabric.id, returnBase: 2, wasteBase: 0 },
          { workOrderMaterialId: matService.id, returnBase: 2, wasteBase: 0 },
        ],
      },
      { approvedControlRequestId: 999 },
    );

    expect(cancelRes.status).toBe("CANCELLED");

    // التحقق من أن القماش عاد للمخزون (كان 100، زاد 2 فصار 102)
    const stockFabric = (
      await db()
        .select()
        .from(s.branchStock)
        .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 200)))
    )[0];
    expect(Number(stockFabric.quantity)).toBe(102);

    // التحقق من أن صنف الخدمة 100 لم يُنشأ له أي صف في branchStock ولا حركة مخزون
    const stockService = await db()
      .select()
      .from(s.branchStock)
      .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 100)));
    expect(stockService).toHaveLength(0);
  });

  it("setWorkOrderMaterials يشفي أمر شغل قديم يحمل سطر صنف خدمة موسوم كأساس مادي ويستبدله بالمواد الصحيحة", async () => {
    // أمر شغل بحالة RECEIVED تم إنشاؤه قديماً قبل الإصلاح: يحمل صنف الخدمة 100 مع isBaseMaterial: true
    const [insertedWo] = await db()
      .insert(s.workOrders)
      .values({
        orderNumber: "WO-TEST-LEGACY-EDIT-1",
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        baseBaseQuantity: 1,
        title: "طلب خدمة قديم يحتاج تعديل المواد",
        quantity: 1,
        salePrice: "15000.00",
        status: "RECEIVED",
        baseConsumesInventory: false,
        version: 1,
      })
      .$returningId();

    const woId = insertedWo.id;

    await db().insert(s.workOrderMaterials).values({
      workOrderId: woId,
      variantId: 100,
      baseQuantity: 1,
      isBaseMaterial: true,
      unitCost: "0.00",
    });

    // المستخدم أو الفني يعدل المواد: يرسل القماش 200 (ويحذف أو يترك سطر الخدمة 100)
    const editRes = await setWorkOrderMaterials(
      {
        workOrderId: woId,
        expectedVersion: 1,
        reason: "إصلاح بنود الأمر وإضافة خامة القماش",
        materials: [
          // حتى لو الواجهة أرسلت سطر الخدمة 100 بالخطأ، الخادم يصفّيه تلقائياً
          { variantId: 100, baseQuantity: 1 },
          { variantId: 200, baseQuantity: 3 },
        ],
      },
      MGR,
    );

    expect(editRes.workOrderId).toBe(woId);

    // التحقق من جدول workOrderMaterials بعد التعديل:
    // 1. سطر الخدمة 100 تم حذفه بالكامل
    // 2. سطر القماش 200 تم حفظه بكمية 3 و isBaseMaterial: false
    const currentMaterials = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, woId));

    expect(currentMaterials).toHaveLength(1);
    expect(currentMaterials[0].variantId).toBe(200);
    expect(currentMaterials[0].baseQuantity).toBe(3);
    expect(currentMaterials[0].isBaseMaterial).toBe(false);
  });

  it("يدعم اختيار متغيّر/لون مادة الوصفة عند الإنشاء ويرفض الناقص أو المزوّر ويخصم/يسترد عند البدء والإلغاء", async () => {
    await db().insert(s.productVariants).values({
      id: 201,
      productId: 20,
      sku: "FABRIC-BLUE",
      variantName: "أزرق",
      color: "أزرق",
      colorHex: "#2563eb",
      costPrice: "3500.00",
      isActive: true,
    });
    await db().insert(s.branchStock).values({ variantId: 201, branchId: 1, quantity: 40 });

    const created = await createRecipe({
      name: "وصفة علم باختيار لون القماش",
      outputVariantId: 100,
      outputProductUnitId: 1000,
      laborPerOutputBase: "0",
      wasteStdPct: "0",
      lines: [
        { inputVariantId: 200, qtyPerOutputBase: "2.0000", allowVariantChoice: true },
        { inputVariantId: 300, qtyPerOutputBase: "1.0000", allowVariantChoice: false },
      ],
    }, MGR);
    const [choiceLine] = await db()
      .select()
      .from(s.productionRecipeLines)
      .where(and(eq(s.productionRecipeLines.recipeId, created.recipeId), eq(s.productionRecipeLines.allowVariantChoice, true)));
    expect(choiceLine).toBeTruthy();

    const customOpts = await getCustomizableRecipeLineOptions({ branchId: 1, variantId: 100 });
    expect(customOpts.lines).toHaveLength(1);
    expect(customOpts.lines[0]?.options.map((o) => o.variantId).sort((a, b) => a - b)).toEqual([200, 201]);
    expect(JSON.stringify(customOpts)).not.toContain("costPrice");

    // variantId=0 / productId=0 أو صنف غير مرتبط بوصفة لا يعيد وصفات الفرع الأخرى أبداً
    expect((await getCustomizableRecipeLineOptions({ branchId: 1, variantId: 0 })).lines).toEqual([]);
    expect((await getCustomizableRecipeLineOptions({ branchId: 1, productId: 0 })).lines).toEqual([]);
    expect((await getCustomizableRecipeLineOptions({ branchId: 1, variantId: 999999 })).lines).toEqual([]);

    await expect(
      createWorkOrder({
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        title: "علم بدون اختيار لون",
        quantity: 2,
        salePrice: "20000.00",
        clientRequestId: randomUUID(),
      }, MGR),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      createWorkOrder({
        branchId: 1,
        customerId: 1,
        baseVariantId: 100,
        baseProductUnitId: 1000,
        title: "علم بمتغير مزور",
        quantity: 2,
        salePrice: "20000.00",
        recipeSelections: [{ recipeLineId: choiceLine!.id, variantId: 300 }],
        clientRequestId: randomUUID(),
      }, MGR),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const woRes = await createWorkOrder({
      branchId: 1,
      customerId: 1,
      baseVariantId: 100,
      baseProductUnitId: 1000,
      title: "علم أزرق",
      quantity: 3,
      salePrice: "45000.00",
      recipeSelections: [{ recipeLineId: choiceLine!.id, variantId: 201 }],
      clientRequestId: randomUUID(),
    }, MGR);

    const woMats = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, woRes.workOrderId));
    expect(woMats.find((m) => m.variantId === 201)?.baseQuantity).toBe(6);
    expect(woMats.find((m) => m.variantId === 200)).toBeUndefined();

    await startWorkOrder(woRes.workOrderId, MGR);
    const woMatsAfterStart = await db()
      .select()
      .from(s.workOrderMaterials)
      .where(eq(s.workOrderMaterials.workOrderId, woRes.workOrderId));
    expect(woMatsAfterStart.find((m) => m.variantId === 201)?.unitCost).toBe("3500.00");
    const [blueAfterStart] = await db()
      .select({ q: s.branchStock.quantity })
      .from(s.branchStock)
      .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 201)));
    const [defaultAfterStart] = await db()
      .select({ q: s.branchStock.quantity })
      .from(s.branchStock)
      .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 200)));
    expect(Number(blueAfterStart?.q)).toBe(34);
    expect(Number(defaultAfterStart?.q)).toBe(100);

    const [startedWo] = await db()
      .select({ version: s.workOrders.version })
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woRes.workOrderId));
    await cancelWorkOrder(woRes.workOrderId, MGR, {
      expectedVersion: Number(startedWo?.version),
      reason: "إلغاء تجريبي",
      confirmAllMaterialsReturnedUsable: true,
    }, { approvedControlRequestId: 1000 });
    const [blueAfterCancel] = await db()
      .select({ q: s.branchStock.quantity })
      .from(s.branchStock)
      .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 201)));
    expect(Number(blueAfterCancel?.q)).toBe(40);
  });
});

