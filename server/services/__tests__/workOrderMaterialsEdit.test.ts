/**
 * تحرير بنود أمر الشغل (`setWorkOrderMaterials`) — الفجوة التي اشتكاها المالك (١٧/٨/٢٦):
 * لا مسار كان يضيف منتجاً لأمر شغلٍ أو يحذفه؛ `updateWorkOrder` وصفيٌّ فقط.
 *
 * الثوابت المحروسة هنا:
 *  ① **قبل البدء** (`RECEIVED`): تحريرٌ بلا أيّ أثر مخزنيّ أو دفتريّ — المواد لم تُستهلَك بعد.
 *  ② **بعد البدء** (`IN_PROGRESS`): كل فرقٍ يقابله **حركة مخزون** معاكسة وقيدُ WIP مُكمِّل،
 *     و`materialsCost` يتبع الفرق. لا تعديل صامت على مواد استُهلكت فعلاً.
 *  ③ **idempotency طبيعيّة**: إرسال القائمة نفسها مرّتين ⇒ فرقٌ صفر ⇒ صفر حركة وصفر قيد.
 *     (هذا سبب اختيار العقد التصريحيّ — شبكة الاستقبال متقطّعة وإعادة الإرسال واقعة.)
 *  ④ كل زيادة بعد البدء تُختم بـWAVG لحظتها، وتبقى الدفعات السابقة بقيمتها التاريخية.
 *  ⑤ الأمر المُسلَّم لا تُعدَّل بنوده، وبضاعة الأمانة لا تصلح مادةً.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { createWorkOrder } from "../workOrder/create";
import { setWorkOrderMaterials } from "../workOrder/materials";
import { startWorkOrder } from "../workOrder/lifecycle";
import {
  decideWorkOrderDesignApproval,
  requestWorkOrderDesignApproval,
} from "./helpers/legacyDesignApprovalFixture";
import {
  approveWorkOrderControlRequest,
  requestWorkOrderControl,
} from "../workOrder/controlRequests";

const TABLES = [
  "idempotencyKeys",
  "accountingEntries", "receipts", "inventoryMovements",
  "workOrderControlRequests", "workOrderEvents", "workOrderDesignRevisions",
  "workOrderMaterials", "workOrderImages", "workOrders",
  "serviceTypes",
  "branchStock", "shifts", "customers",
  "productPrices", "productUnits", "productVariants", "products",
  "branches", "users",
];

const CASHIER = { userId: 2, branchId: 1, role: "cashier" };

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
  await d.insert(s.branches).values({ id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" });
  await d.insert(s.users).values([
    { id: 1, openId: "mgr1", name: "مدير ١", role: "manager", loginMethod: "local", branchId: 1 },
    { id: 2, openId: "c1", name: "كاشير ١", role: "cashier", loginMethod: "local", branchId: 1 },
    { id: 3, openId: "mgr3", name: "مدير مراجعة", role: "manager", loginMethod: "local", branchId: 1 },
  ]);
  await d.insert(s.serviceTypes).values({
    name: "موافقة تصميم",
    defaultKind: "SERVICE_REQUEST",
    defaultPriority: "HIGH",
    slaHours: 24,
    blocksExecution: true,
    isActive: true,
  });
  await d.insert(s.customers).values({ id: 1, name: "عميل أ", defaultPriceTier: "RETAIL", currentBalance: "0" });
  // مواد صالحة وأصناف غير مؤهلة لاختبار الحارس المشترك عند الإنشاء/البدء/التحرير.
  await d.insert(s.products).values([
    { id: 1, name: "ورق" },
    { id: 2, name: "حبر" },
    { id: 3, name: "صنف أمانة", isConsignment: true, consignorId: null },
    { id: 4, name: "منتج معطل", isActive: false },
    { id: 5, name: "منتج متغيره معطل" },
    { id: 6, name: "خدمة لا مخزون لها", isService: true },
    { id: 7, name: "بكج بلا رصيد ذاتي", isBundle: true },
    { id: 8, name: "منتج حالته غير محسومة", isActive: null },
  ]);
  await d.insert(s.productVariants).values([
    { id: 1, productId: 1, sku: "PAPER", costPrice: "1000.00" },
    { id: 2, productId: 2, sku: "INK", costPrice: "2500.00" },
    { id: 3, productId: 3, sku: "CONSIGN", costPrice: "500.00" },
    { id: 4, productId: 4, sku: "INACTIVE-PRODUCT", costPrice: "500.00" },
    { id: 5, productId: 5, sku: "INACTIVE-VARIANT", costPrice: "500.00", isActive: false },
    { id: 6, productId: 6, sku: "SERVICE", costPrice: "0.00" },
    { id: 7, productId: 7, sku: "BUNDLE", costPrice: "0.00" },
    { id: 8, productId: 8, sku: "NULL-ACTIVE", costPrice: "500.00" },
  ]);
  await d.insert(s.productUnits).values([
    { id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
    { id: 2, variantId: 2, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
    { id: 3, variantId: 3, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
  ]);
  await d.insert(s.branchStock).values([
    { variantId: 1, branchId: 1, quantity: 500 },
    { variantId: 2, branchId: 1, quantity: 500 },
    { variantId: 3, branchId: 1, quantity: 500 },
  ]);
}

async function newWorkOrder(materials: Array<{ variantId: number; baseQuantity: number }>) {
  const res = await createWorkOrder(
    { branchId: 1, customerId: 1, title: "طلب طباعة", salePrice: "50000", quantity: 1, materials },
    CASHIER,
  );
  return (res as { workOrderId: number }).workOrderId;
}

const loadWo = async (id: number) =>
  (await db().select().from(s.workOrders).where(eq(s.workOrders.id, id)).limit(1))[0];

async function approveCurrentDesign(workOrderId: number) {
  const requested = await requestWorkOrderDesignApproval(
    {
      workOrderId,
      requestKey: `materials-design-request:${randomUUID()}`,
      note: "اعتماد التصميم قبل بدء استهلاك المواد",
    },
    { userId: 1, branchId: 1, role: "manager" },
  );
  await decideWorkOrderDesignApproval(
    {
      approvalId: Number(requested.approval.id),
      decisionKey: `materials-design-approve:${randomUUID()}`,
      decision: "APPROVED",
      reason: "راجع العميل التصميم ووافق على بدء التنفيذ",
      evidence: {
        type: "WHATSAPP_MESSAGE",
        reference: `wamid.materials.${randomUUID()}`,
      },
    },
    { userId: 3, branchId: 1, role: "manager" },
  );
}

async function startApprovedWorkOrder(workOrderId: number) {
  await approveCurrentDesign(workOrderId);
  return startWorkOrder(workOrderId, CASHIER);
}

async function editMaterials(
  workOrderId: number,
  materials: Array<{ variantId: number; baseQuantity: number }>,
  actor: { userId: number; branchId: number; role: string } = CASHIER,
) {
  const workOrder = await loadWo(workOrderId);
  return setWorkOrderMaterials(
    {
      workOrderId,
      expectedVersion: Number(workOrder.version),
      reason: "تعديل مواد أمر الشغل ضمن سيناريو الاختبار التشغيلي",
      materials,
    },
    actor,
  );
}

async function editMaterialsAfterStart(
  workOrderId: number,
  materials: Array<{ variantId: number; baseQuantity: number }>,
) {
  const workOrder = await loadWo(workOrderId);
  const request = await requestWorkOrderControl({
    requestKey: `materials-control:${randomUUID()}`,
    workOrderId,
    requestType: "MATERIAL_ADJUST",
    baseVersion: Number(workOrder.version),
    reason: "تعديل مواد بعد بدء التنفيذ ضمن سيناريو الاختبار التشغيلي",
    payload: { materials },
  }, CASHIER);
  // مسار الاعتماد هو الذي يمرر approvedControlRequestId إلى setWorkOrderMaterialsInTx.
  return approveWorkOrderControlRequest(
    Number(request.id),
    { userId: 3, branchId: 1, role: "manager" },
    "راجعت فرق المواد بعد بدء التنفيذ",
  );
}

const loadMats = async (id: number) =>
  db().select().from(s.workOrderMaterials).where(eq(s.workOrderMaterials.workOrderId, id));

const stockOf = async (variantId: number) =>
  Number(
    (await db().select().from(s.branchStock).where(and(
      eq(s.branchStock.variantId, variantId), eq(s.branchStock.branchId, 1),
    )).limit(1))[0]?.quantity ?? 0,
  );

const movementCount = async (workOrderId: number) =>
  (await db().select().from(s.inventoryMovements).where(and(
    eq(s.inventoryMovements.referenceType, "WORK_ORDER"),
    eq(s.inventoryMovements.referenceId, workOrderId),
  ))).length;

const wipEntries = async () =>
  db().select().from(s.accountingEntries).where(eq(s.accountingEntries.entryType, "ADJUST"));

beforeEach(async () => {
  await reset();
  await seed();
});

describe("① قبل البدء — تحريرٌ بلا أثر مخزنيّ أو دفتريّ", () => {
  it("إضافة صنف وحذف آخر وتغيير كمّية: الصفوف تتبع الطلب والمخزون لا يتحرّك", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    const stockBefore = await stockOf(1);

    const res = await editMaterials(woId, [
      { variantId: 1, baseQuantity: 25 },
      { variantId: 2, baseQuantity: 4 },
    ]);

    expect(res.stockAdjusted).toBe(false);
    expect(res.changed).toEqual([{ variantId: 1, from: 10, to: 25 }]);
    expect(res.added).toEqual([{ variantId: 2, baseQuantity: 4 }]);

    const mats = await loadMats(woId);
    expect(mats).toHaveLength(2);
    // لم تُستهلَك بعد ⇒ لا لقطة تكلفة (تُكتب عند البدء).
    expect(mats.every((m) => Number(m.unitCost) === 0)).toBe(true);
    expect(await stockOf(1)).toBe(stockBefore);
    expect(await movementCount(woId)).toBe(0);
    expect(await wipEntries()).toHaveLength(0);
  });

  it("حذف كل المواد مسموح (قائمة فارغة)", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    const res = await editMaterials(woId, []);
    expect(res.removed).toEqual([{ variantId: 1, baseQuantity: 10 }]);
    expect(await loadMats(woId)).toHaveLength(0);
  });

  it("يوسم الأمر «مُعدَّل» بعدّاد يتصاعد — لا يُشتقّ من updatedAt", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    expect(Number((await loadWo(woId)).materialsEditCount)).toBe(0);

    await editMaterials(woId, [{ variantId: 1, baseQuantity: 11 }]);
    await editMaterials(woId, [{ variantId: 1, baseQuantity: 12 }]);

    const wo = await loadWo(woId);
    expect(Number(wo.materialsEditCount)).toBe(2);
    expect(Number(wo.materialsEditedBy)).toBe(CASHIER.userId);
    expect(wo.materialsEditedAt).toBeTruthy();
  });
});

describe("② بعد البدء — كل فرقٍ يقابله حركةٌ وقيدٌ مُكمِّل", () => {
  it("يرفض التعديل المباشر بعد البدء بلا طلب تحكم معتمد", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId);

    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 15 },
    ])).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("زيادة الكمّية تستهلك الفرق من الرفّ وترفع materialsCost وترحّل WIP بالفرق وحده", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]); // 10 × 1000 = 10,000
    await startApprovedWorkOrder(woId);
    expect(Number((await loadWo(woId)).materialsCost)).toBeCloseTo(10000, 2);
    const stockAfterStart = await stockOf(1); // 500 − 10 = 490

    await editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 15 },
    ]);

    expect(await stockOf(1)).toBe(stockAfterStart - 5); // الفرق وحده خرج
    expect(Number((await loadWo(woId)).materialsCost)).toBeCloseTo(15000, 2);

    // قيدان: استهلاك البدء (10,000) + المُكمِّل (5,000) — لا إعادة ترحيلٍ للإجمالي.
    const adjusts = await wipEntries();
    expect(adjusts).toHaveLength(2);
    const delta = adjusts.find((e) => Number(e.amount) === 5000);
    expect(delta).toBeTruthy();
  });

  it("حذف مادة بعد البدء يعيدها للرفّ ويعكس حصّتها من WIP بقيدٍ سالب", async () => {
    const woId = await newWorkOrder([
      { variantId: 1, baseQuantity: 10 },
      { variantId: 2, baseQuantity: 4 },
    ]); // 10,000 + 10,000 = 20,000
    await startApprovedWorkOrder(woId);
    const inkAfterStart = await stockOf(2); // 500 − 4 = 496

    await editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 10 },
    ]);

    expect((await loadMats(woId)).map((row) => Number(row.variantId))).toEqual([1]);
    expect(await stockOf(2)).toBe(inkAfterStart + 4); // عادت للرفّ كاملةً
    expect(Number((await loadWo(woId)).materialsCost)).toBeCloseTo(10000, 2);
    const negative = (await wipEntries()).find((e) => Number(e.amount) === -10000);
    expect(negative).toBeTruthy(); // عكسٌ صريح لا حذفٌ صامت
  });

  it("④ الزيادة بعد البدء تُصرف بـWAVG الحالي كدفعة مستقلة وتحفظ قيمة الدفعة السابقة", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId); // لقطة 1000

    // ارتفع WAVG لاحقاً: العشر السابقة تبقى @1000، والقطعة الجديدة وحدها @9999.
    await db().update(s.productVariants).set({ costPrice: "9999.00" }).where(eq(s.productVariants.id, 1));

    await editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 11 },
    ]);
    expect(Number((await loadWo(woId)).materialsCost)).toBeCloseTo(19999, 2);
    expect((await loadMats(woId)).sort((a, b) => Number(a.id) - Number(b.id)).map((row) => ({
      quantity: Number(row.baseQuantity),
      unitCost: row.unitCost,
    }))).toEqual([
      { quantity: 10, unitCost: "1000.00" },
      { quantity: 1, unitCost: "9999.00" },
    ]);

    // الردّ يستهلك أحدث دفعة أولاً ويعيدها بقيمتها 9999، لا بلقطة الدفعة الأولى 1000.
    await db().update(s.branchStock).set({ quantity: 500 }).where(and(
      eq(s.branchStock.variantId, 1),
      eq(s.branchStock.branchId, 1),
    ));
    await db().update(s.productVariants).set({ costPrice: "1040.00" })
      .where(eq(s.productVariants.id, 1));
    await editMaterialsAfterStart(woId, [{ variantId: 1, baseQuantity: 10 }]);

    expect(await stockOf(1)).toBe(501);
    expect((await db().select({ cost: s.productVariants.costPrice }).from(s.productVariants)
      .where(eq(s.productVariants.id, 1)))[0].cost).toBe("1057.88");
    expect(Number((await loadWo(woId)).materialsCost)).toBe(10000);
    expect((await loadMats(woId)).map((row) => ({
      quantity: Number(row.baseQuantity),
      unitCost: row.unitCost,
    }))).toEqual([{ quantity: 10, unitCost: "1000.00" }]);
  });

  it("تخفيض مادة مستهلَكة يعيد فرقها بالقيمة التاريخية ويمزج WAVG", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId); // خرجت 10 @ 1000، فبقي 490.

    // حالة استلام لاحق صحيحة مكافئة: 10 @ 3000 رفعت الرصيد إلى 500 وWAVG إلى 1040.
    await db().update(s.branchStock).set({ quantity: 500 }).where(and(
      eq(s.branchStock.variantId, 1),
      eq(s.branchStock.branchId, 1),
    ));
    await db().update(s.productVariants).set({ costPrice: "1040.00" })
      .where(eq(s.productVariants.id, 1));

    await editMaterialsAfterStart(woId, [{ variantId: 1, baseQuantity: 5 }]);

    // عاد الفرق 5 @ 1000: (500×1040 + 5×1000) / 505 = 1039.60.
    expect(await stockOf(1)).toBe(505);
    expect((await db().select({ cost: s.productVariants.costPrice }).from(s.productVariants)
      .where(eq(s.productVariants.id, 1)))[0].cost).toBe("1039.60");
    expect(Number((await loadWo(woId)).materialsCost)).toBe(5000);
  });
});

describe("③ idempotency طبيعيّة + حرّاس", () => {
  it("يحمي حصة الصنف الأساس المادي قبل البدء وبعده ويسمح بالزيادة فقط", async () => {
    const created = await createWorkOrder({
      branchId: 1,
      customerId: 1,
      baseVariantId: 1,
      baseProductUnitId: 1,
      title: "طلب بصنف أساس مادي",
      salePrice: "50000",
      quantity: 5,
      materials: [],
    }, CASHIER);
    const woId = Number((created as { workOrderId: number }).workOrderId);
    expect(await loadMats(woId)).toMatchObject([
      { variantId: 1, baseQuantity: 5, isBaseMaterial: true },
    ]);

    await expect(editMaterials(woId, [])).rejects.toThrowError(/الصنف الأساس/);
    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 4 },
    ])).rejects.toThrowError(/الصنف الأساس/);

    await editMaterials(woId, [{ variantId: 1, baseQuantity: 6 }]);
    expect(await loadMats(woId)).toMatchObject([
      { variantId: 1, baseQuantity: 6, isBaseMaterial: true },
    ]);

    await startApprovedWorkOrder(woId);
    await expect(editMaterialsAfterStart(woId, [])).rejects.toThrowError(/الصنف الأساس/);
    expect(await loadMats(woId)).toMatchObject([
      { variantId: 1, baseQuantity: 6, isBaseMaterial: true, unitCost: "1000.00" },
    ]);
  });

  it("يرفض عند الإنشاء كل مادة غير نشطة أو غير مخزنية مملوكة ذرّياً", async () => {
    const invalid: Array<[number, RegExp]> = [
      [3, /أمانة/],
      [4, /معطّل/],
      [5, /معطّل/],
      [6, /خدمة/],
      [7, /بكج/],
      [8, /معطّل/],
    ];
    for (const [variantId, message] of invalid) {
      await expect(newWorkOrder([{ variantId, baseQuantity: 1 }])).rejects.toThrowError(message);
    }
    expect(await db().select().from(s.workOrders)).toHaveLength(0);
  });

  it("يعيد التحقق عند البدء ويرفض مادة عُطّل متغيرها بعد الإنشاء بلا حركة أو تغيير حالة", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    const stockBefore = await stockOf(1);
    await db().update(s.productVariants).set({ isActive: false }).where(eq(s.productVariants.id, 1));

    await expect(startApprovedWorkOrder(woId)).rejects.toThrowError(/معطّل/);

    expect((await loadWo(woId)).status).toBe("RECEIVED");
    expect(await stockOf(1)).toBe(stockBefore);
    expect(await movementCount(woId)).toBe(0);
  });

  it("لا يحوّل allowBackorder إلى ترخيص لاستهلاك مادة أمر شغل بالسالب عند البدء", async () => {
    await db()
      .update(s.products)
      .set({ allowBackorder: true })
      .where(eq(s.products.id, 1));
    await expect(
      newWorkOrder([{ variantId: 1, baseQuantity: 501 }]),
    ).rejects.toThrowError(/المخزون غير كافٍ/);

    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 500 }]);
    await db()
      .update(s.branchStock)
      .set({ quantity: 499 })
      .where(and(eq(s.branchStock.variantId, 1), eq(s.branchStock.branchId, 1)));

    await expect(startApprovedWorkOrder(woId)).rejects.toThrowError(
      /المخزون غير كافٍ/,
    );

    expect((await loadWo(woId)).status).toBe("RECEIVED");
    expect(await stockOf(1)).toBe(499);
    expect(await movementCount(woId)).toBe(0);
  });

  it("بدء أمرين متزامنين يتشاركان المادة نفسها لا يسبب deadlock ويحترم السقف المشترك", async () => {
    const woA = await newWorkOrder([{ variantId: 1, baseQuantity: 200 }]);
    const woB = await newWorkOrder([{ variantId: 1, baseQuantity: 200 }]);

    const [resA, resB] = await Promise.all([
      startWorkOrder(woA, CASHIER),
      startWorkOrder(woB, CASHIER),
    ]);
    expect(resA.status).toBe("IN_PROGRESS");
    expect(resB.status).toBe("IN_PROGRESS");
    expect(await stockOf(1)).toBe(100);
  });

  it("لا يسمح allowBackorder بزيادة مادة مستهلَكة فوق الرصيد", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 500 }]);
    await startApprovedWorkOrder(woId);
    await db()
      .update(s.products)
      .set({ allowBackorder: true })
      .where(eq(s.products.id, 1));

    await expect(editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 501 },
    ])).rejects.toThrowError(/المخزون غير كافٍ/);

    expect(await stockOf(1)).toBe(0);
    expect(await loadMats(woId)).toMatchObject([
      { variantId: 1, baseQuantity: 500, unitCost: "1000.00" },
    ]);
    expect(Number((await loadWo(woId)).materialsCost)).toBe(500000);
  });

  it("يرفض عند التحرير إضافة خدمة أو بكج ولا يغيّر القائمة القائمة", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);

    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 10 },
      { variantId: 6, baseQuantity: 1 },
    ])).rejects.toThrowError(/خدمة/);
    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 10 },
      { variantId: 7, baseQuantity: 1 },
    ])).rejects.toThrowError(/بكج/);

    expect(await loadMats(woId)).toMatchObject([{ variantId: 1, baseQuantity: 10 }]);
  });

  it("يعيد التحقق حتى في تحرير بلا فرق ويرفض مادة أصبحت معطلة", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await db().update(s.products).set({ isActive: false }).where(eq(s.products.id, 1));

    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 10 },
    ])).rejects.toThrowError(/معطّل/);

    expect(Number((await loadWo(woId)).materialsEditCount)).toBe(0);
  });

  it("يسمح بعد البدء بحذف مادة عُطلت لاحقاً ويعيدها للرف", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId);
    expect(await stockOf(1)).toBe(490);
    await db().update(s.productVariants).set({ isActive: false }).where(eq(s.productVariants.id, 1));

    await editMaterialsAfterStart(woId, []);

    expect(await loadMats(woId)).toHaveLength(0);
    expect(await stockOf(1)).toBe(500);
    expect(Number((await loadWo(woId)).materialsCost)).toBe(0);
  });

  it("يسمح بعد البدء بتخفيض مادة عُطلت لاحقاً جزئياً ويعكس الفرق فقط", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId);
    await db().update(s.productVariants).set({ isActive: false }).where(eq(s.productVariants.id, 1));

    await editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 4 },
    ]);

    expect(await loadMats(woId)).toMatchObject([
      { variantId: 1, baseQuantity: 4, unitCost: "1000.00" },
    ]);
    expect(await stockOf(1)).toBe(496);
    expect(Number((await loadWo(woId)).materialsCost)).toBe(4000);
  });

  it("يرفض عكس مادة مستهلَكة أُعيد تصنيفها إلى خدمة كي لا يعكس WIP بلا حركة مخزون", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId);
    await db().update(s.products).set({ isService: true }).where(eq(s.products.id, 1));

    await expect(editMaterialsAfterStart(woId, [
      { variantId: 1, baseQuantity: 5 },
    ])).rejects.toThrowError(
      /ليست مادة مخزنية/,
    );

    expect(await loadMats(woId)).toHaveLength(1);
    expect(await stockOf(1)).toBe(490);
    expect(Number((await loadWo(woId)).materialsCost)).toBe(10000);
  });

  it("إرسال القائمة نفسها مرّتين: الثانية صفر حركة وصفر قيد", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await startApprovedWorkOrder(woId);

    const desired = [{ variantId: 1, baseQuantity: 15 }];
    await editMaterialsAfterStart(woId, desired);
    const movementsAfterFirst = await movementCount(woId);
    const entriesAfterFirst = (await wipEntries()).length;
    const stockAfterFirst = await stockOf(1);

    await editMaterialsAfterStart(woId, desired);

    expect(await movementCount(woId)).toBe(movementsAfterFirst);
    expect((await wipEntries()).length).toBe(entriesAfterFirst);
    expect(await stockOf(1)).toBe(stockAfterFirst);
    // والعدّاد لا يتضخّم بإعادة إرسالٍ لم تغيّر شيئاً.
    expect(Number((await loadWo(woId)).materialsEditCount)).toBe(1);
  });

  it("بضاعة الأمانة لا تصلح مادةً — تُرفض ولا تُكتب", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 10 },
      { variantId: 3, baseQuantity: 2 },
    ])).rejects.toThrowError(/مادة أمر الشغل/);
    expect(await loadMats(woId)).toHaveLength(1);
  });

  it("يرفض الصفر والسالب والدقة الزائدة ويقبل الكسر الموجب للمواد", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    for (const baseQuantity of [0, -1, 0.00001]) {
      await expect(editMaterials(woId, [
        { variantId: 1, baseQuantity },
      ])).rejects.toThrowError(/موجبة بدقة أربع/);
    }
    expect(await loadMats(woId)).toMatchObject([{ variantId: 1, baseQuantity: 10 }]);
    await editMaterials(woId, [{ variantId: 1, baseQuantity: 1.5 }]);
    expect(await loadMats(woId)).toMatchObject([{ variantId: 1, baseQuantity: 1.5 }]);
    expect(await stockOf(1)).toBe(500); // لم يبدأ التنفيذ بعد.
  });

  it("أمرٌ مُسلَّم لا تُعدَّل بنوده", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await db().update(s.workOrders).set({ status: "DELIVERED" }).where(eq(s.workOrders.id, woId));
    await expect(editMaterials(woId, [
      { variantId: 1, baseQuantity: 5 },
    ])).rejects.toThrowError(/مُسلَّم/);
  });

  it("عزل الفرع: كاشير فرعٍ آخر لا يعدّل بنود أمرٍ ليس لفرعه", async () => {
    const woId = await newWorkOrder([{ variantId: 1, baseQuantity: 10 }]);
    await expect(editMaterials(
      woId,
      [{ variantId: 1, baseQuantity: 5 }],
      { userId: 2, branchId: 99, role: "cashier" },
    )).rejects.toThrowError(/لا يخصّ فرعك/);
  });
});
