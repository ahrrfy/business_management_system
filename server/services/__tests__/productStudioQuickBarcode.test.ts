import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { __resetImageStoreForTest } from "../../lib/imageStore";
import {
  approveStudioTask,
  quickAiTransform,
  quickBarcodeLookup,
  quickSaveBarcodeProductImage,
  type ProductStudioActor,
} from "../productStudioService";
import { routeOperationAuthority } from "../authorization/operationAuthority";
import {
  getAiStudioConfig,
  updateAiImageStudioSettings,
  updateImageStudioSettings,
} from "../imageStudioSettingsService";
import { __resetKeyCacheForTests } from "../cryptoService";

const PNG_1X1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const WEBP_1X1 = "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

const ORIGINAL_KEY = process.env.INTEGRATIONS_ENCRYPTION_KEY;
const TEST_KEY_HEX = crypto.randomBytes(32).toString("hex");

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set");
  return value;
}

const manager: ProductStudioActor = { userId: 101, branchId: 1, role: "manager" };
const photographer: ProductStudioActor = { userId: 102, branchId: 1, role: "print_operator" };

let storeDir = "";
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

async function seed() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع التجريبي", code: "EXP1", type: "MAIN" },
  ]);
  await d.insert(s.users).values([
    {
      id: 101,
      openId: "quick-mgr",
      name: "مدير الاستوديو",
      role: "manager",
      branchId: 1,
    },
    {
      id: 102,
      openId: "quick-photo",
      name: "مصور الاستوديو",
      role: "print_operator",
      branchId: 1,
    },
  ]);
  await d.insert(s.categories).values([
    { id: 50, name: "إلكترونيات" },
  ]);
  await d.insert(s.products).values([
    {
      id: 801,
      name: "سماعة لاسلكية برو",
      brand: "سوني",
      modelName: "WH-1000XM5",
      categoryId: 50,
      description: "سماعة رأس عازلة للضوضاء",
      isActive: true,
      isService: false,
    },
  ]);
  await d.insert(s.productVariants).values([
    {
      id: 801,
      productId: 801,
      variantName: "أسود ملكي",
      sku: "SONY-WH5-BLK",
      costPrice: "100",
      isActive: true,
    },
  ]);
  await d.insert(s.productUnits).values([
    {
      id: 801,
      variantId: 801,
      unitName: "قطعة",
      barcode: "6291100223344",
      conversionFactor: "1",
      isBaseUnit: true,
      isActive: true,
    },
  ]);
}

beforeEach(async () => {
  process.env.INTEGRATIONS_ENCRYPTION_KEY = TEST_KEY_HEX;
  __resetKeyCacheForTests();
  storeDir = await mkdtemp(path.join(tmpdir(), "erp-quick-barcode-"));
  process.env.IMAGE_STORE_DRIVER = "fs";
  process.env.IMAGE_STORE_DIR = storeDir;
  __resetImageStoreForTest();
  await seed();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (ORIGINAL_KEY === undefined) delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
  else process.env.INTEGRATIONS_ENCRYPTION_KEY = ORIGINAL_KEY;
  __resetKeyCacheForTests();
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  __resetImageStoreForTest();
  delete process.env.IMAGE_STORE_DIR;
  delete process.env.IMAGE_STORE_DRIVER;
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

describe("quickBarcodeLookup & quickSaveBarcodeProductImage", () => {
  it("looks up product by barcode and returns details with existing images list", async () => {
    const result = await quickBarcodeLookup(photographer, { barcode: "6291100223344" });
    expect(result.product).toBeDefined();
    expect(result.product?.name).toBe("سماعة لاسلكية برو");
    expect(result.product?.brand).toBe("سوني");
    expect(result.product?.modelName).toBe("WH-1000XM5");
    expect(result.product?.categoryName).toBe("إلكترونيات");
    expect(result.product?.variantName).toBe("أسود ملكي");
    expect(result.product?.barcode).toBe("6291100223344");
    expect(result.images).toEqual([]);
  });

  it("returns not found error for nonexistent barcode", async () => {
    await expect(quickBarcodeLookup(photographer, { barcode: "9999999999999" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("looks up product and row directly by productId and variantId even without barcode", async () => {
    const result = await quickBarcodeLookup(photographer, { productId: 801, variantId: 801 });
    expect(result.product).toMatchObject({
      id: 801,
      name: "سماعة لاسلكية برو",
      brand: "سوني",
      modelName: "WH-1000XM5",
      categoryName: "إلكترونيات",
      variantId: 801,
      variantName: "أسود ملكي",
      unitName: "قطعة",
      barcode: "6291100223344",
    });
    expect(result.images).toEqual([]);
  });

  it("manager path: auto-approves and publishes image directly without review queue", async () => {
    const saveResult = await quickSaveBarcodeProductImage(manager, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
      setAsPrimary: true,
    });

    expect(saveResult.success).toBe(true);
    expect(saveResult.autoApproved).toBe(true);
    expect(saveResult.imageId).toBeGreaterThan(0);
    expect(saveResult.url).toBeTruthy();

    // Verify productImages table has APPROVED record
    const images = await db()
      .select()
      .from(s.productImages)
      .where(eq(s.productImages.productId, 801));
    expect(images).toHaveLength(1);
    expect(images[0].reviewStatus).toBe("APPROVED");
    expect(images[0].isPrimary).toBe(true);
    expect(images[0].originalKey).toBeNull();
    expect(images[0].publishedStudioJobId).toBe(saveResult.jobId);

    // Verify productImageJobs record has APPROVED status and zero raw originalObjectKey
    const jobs = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saveResult.jobId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("APPROVED");
    expect(jobs[0].originalObjectKey).toBeNull();
    expect(jobs[0].reviewedBy).toBe(manager.userId);

    // After approval, quickBarcodeLookup should return this newly approved image
    const lookupAfter = await quickBarcodeLookup(photographer, { barcode: "6291100223344" });
    expect(lookupAfter.product).toBeDefined();
    expect(lookupAfter.images).toHaveLength(1);
    expect(lookupAfter.images[0].id).toBe(saveResult.imageId);
    expect(lookupAfter.images[0].isPrimary).toBe(true);
  });

  it("photographer path: creates job with PENDING_REVIEW for manager review", async () => {
    const saveResult = await quickSaveBarcodeProductImage(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "CUT",
    });

    expect(saveResult.success).toBe(true);
    expect(saveResult.autoApproved).toBe(false);
    expect(saveResult.imageId).toBeNull();
    expect(saveResult.url).toBeNull();
    expect(saveResult.jobId).toBeGreaterThan(0);

    // Should NOT insert into productImages yet
    const images = await db()
      .select()
      .from(s.productImages)
      .where(eq(s.productImages.productId, 801));
    expect(images).toHaveLength(0);

    // Should be in productImageJobs with PENDING_REVIEW
    const jobs = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saveResult.jobId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("PENDING_REVIEW");
    expect(jobs[0].originalObjectKey).toBeNull();
    expect(jobs[0].submittedBy).toBe(photographer.userId);
  });

  it("photographer path with PRO (remove.bg) creates job with mode PRO, and approval publishes with STUDIO_PRO origin", async () => {
    const saveResult = await quickSaveBarcodeProductImage(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "PRO",
    });

    expect(saveResult.success).toBe(true);
    expect(saveResult.autoApproved).toBe(false);

    // Job should have mode PRO
    const jobs = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saveResult.jobId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].mode).toBe("PRO");
    expect(jobs[0].status).toBe("PENDING_REVIEW");

    // When manager approves the task
    const approved = await approveStudioTask(manager, saveResult.jobId);
    expect(approved.imageId).toBeGreaterThan(0);

    // Image in productImages should have origin STUDIO_PRO
    const images = await db()
      .select()
      .from(s.productImages)
      .where(eq(s.productImages.productId, 801));
    expect(images).toHaveLength(1);
    expect(images[0].origin).toBe("STUDIO_PRO");
  });

  it("manager path with PRO (remove.bg) auto-approves and publishes image with STUDIO_PRO origin", async () => {
    const saveResult = await quickSaveBarcodeProductImage(manager, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "PRO",
      setAsPrimary: true,
    });

    expect(saveResult.success).toBe(true);
    expect(saveResult.autoApproved).toBe(true);

    const images = await db()
      .select()
      .from(s.productImages)
      .where(eq(s.productImages.productId, 801));
    expect(images).toHaveLength(1);
    expect(images[0].reviewStatus).toBe("APPROVED");
    expect(images[0].origin).toBe("STUDIO_PRO");

    const jobs = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saveResult.jobId));
    expect(jobs[0].mode).toBe("PRO");
    expect(jobs[0].status).toBe("APPROVED");
  });

  it("saves image for a product without barcode (barcode: null/undefined) and marks staging objects REFERENCED", async () => {
    await db().insert(s.products).values([
      {
        id: 802,
        name: "منتج بدون باركود",
        categoryId: 50,
        isActive: true,
        isService: false,
      },
    ]);

    const lookup = await quickBarcodeLookup(manager, { productId: 802, variantId: null });
    expect(lookup.product).toMatchObject({
      id: 802,
      name: "منتج بدون باركود",
      variantId: null,
      barcode: "",
    });

    const saveResult = await quickSaveBarcodeProductImage(manager, {
      productId: 802,
      variantId: null,
      barcode: undefined,
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
      setAsPrimary: true,
    });

    expect(saveResult.success).toBe(true);
    expect(saveResult.autoApproved).toBe(true);
    expect(saveResult.imageId).toBeGreaterThan(0);

    const [job] = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saveResult.jobId));
    expect(job.processedObjectKey).toBeTruthy();

    const stagingRows = await db()
      .select()
      .from(s.productImageObjectStaging)
      .where(eq(s.productImageObjectStaging.objectKey, job.processedObjectKey!));
    expect(stagingRows).toHaveLength(1);
    expect(stagingRows[0].state).toBe("REFERENCED");
    expect(stagingRows[0].referencedAt).toBeTruthy();
  });

  it("allows photographer to submit multiple quick captures for the same product/variant without activeSlot collision and preserves slot order on out-of-order approval", async () => {
    const [first, second] = await Promise.all([
      quickSaveBarcodeProductImage(photographer, {
        productId: 801,
        variantId: 801,
        barcode: null,
        originalDataUrl: PNG_1X1,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
      quickSaveBarcodeProductImage(photographer, {
        productId: 801,
        variantId: 801,
        barcode: null,
        originalDataUrl: PNG_1X1,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ]);

    expect(first.jobId).toBeGreaterThan(0);
    expect(second.jobId).toBeGreaterThan(0);

    const [jobA] = await db().select().from(s.productImageJobs).where(eq(s.productImageJobs.id, first.jobId));
    const [jobB] = await db().select().from(s.productImageJobs).where(eq(s.productImageJobs.id, second.jobId));
    const slots = [jobA.activeSlot, jobB.activeSlot].sort((a, b) => Number(a) - Number(b));
    expect(slots).toEqual([1, 2]);

    const slot1Job = Number(jobA.activeSlot) === 1 ? jobA : jobB;
    const slot2Job = Number(jobA.activeSlot) === 2 ? jobA : jobB;

    // اعتماد الفتحة الثانية أولاً ثمّ الأولى — يجب أن تصحّح الفتحة 1 الصورة الرئيسية والترتيب.
    const approvedSlot2 = await approveStudioTask(manager, Number(slot2Job.id));
    const approvedSlot1 = await approveStudioTask(manager, Number(slot1Job.id));

    const [img1] = await db().select().from(s.productImages).where(eq(s.productImages.id, approvedSlot1.imageId));
    const [img2] = await db().select().from(s.productImages).where(eq(s.productImages.id, approvedSlot2.imageId));
    expect(img1.isPrimary).toBe(true);
    expect(img1.sortOrder).toBe(0);
    expect(img2.isPrimary).toBe(false);
    expect(img2.sortOrder).toBe(1);
  });

  it("rejects service products and inactive products/variants/units for non-managers in direct-ID lookup and save", async () => {
    await db().insert(s.products).values([
      {
        id: 804,
        name: "خدمة صيانة فورية",
        categoryId: 50,
        isActive: true,
        isService: true,
      },
      {
        id: 805,
        name: "منتج موقوف مؤقتاً",
        categoryId: 50,
        isActive: false,
        isService: false,
      },
    ]);

    await expect(
      quickBarcodeLookup(manager, { productId: 804 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      quickSaveBarcodeProductImage(manager, {
        productId: 804,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      quickBarcodeLookup(photographer, { productId: 805 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      quickSaveBarcodeProductImage(photographer, {
        productId: 805,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const managerInactiveLookup = await quickBarcodeLookup(manager, { productId: 805 });
    expect(managerInactiveLookup.product.id).toBe(805);
    expect(managerInactiveLookup.product.isActive).toBe(false);
  });

  it("rejects mismatched or nonexistent variantId in quickBarcodeLookup and quickSaveBarcodeProductImage", async () => {
    await expect(
      quickBarcodeLookup(photographer, { productId: 801, variantId: 999999 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      quickSaveBarcodeProductImage(manager, {
        productId: 801,
        variantId: 999999,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("recognizes operation-authorized managers on inactive products/variants/units in both barcode and direct-ID flows", async () => {
    await db().insert(s.products).values({
      id: 806,
      name: "منتج موقوف لاختبار صلاحية العملية",
      categoryId: 50,
      isActive: false,
      isService: false,
    });
    await db().insert(s.productVariants).values({
      id: 806,
      productId: 806,
      variantName: "موقوف",
      sku: "INACT-806",
      costPrice: "50",
      isActive: false,
    });
    await db().insert(s.productUnits).values({
      id: 806,
      variantId: 806,
      unitName: "قطعة",
      barcode: "6299999888777",
      conversionFactor: "1",
      isBaseUnit: true,
      isActive: false,
    });

    const opPolicy = {
      version: 1 as const,
      grants: {
        "operation.productStudio.quickBarcodeLookup": true,
        "operation.productStudio.quickSaveBarcodeProductImage": true,
        "operation.productStudio.approve": true,
      },
    };
    await db()
      .update(s.users)
      .set({ operationPolicy: opPolicy })
      .where(eq(s.users.id, 101));

    const lookupActor: ProductStudioActor = {
      userId: 101,
      branchId: 1,
      role: "manager",
      operationAuthority: routeOperationAuthority(
        { id: 101, role: "manager", operationPolicy: opPolicy },
        "productStudio.quickBarcodeLookup",
      ),
    };
    const saveActor: ProductStudioActor = {
      userId: 101,
      branchId: 1,
      role: "manager",
      operationAuthority: routeOperationAuthority(
        { id: 101, role: "manager", operationPolicy: opPolicy },
        "productStudio.quickSaveBarcodeProductImage",
      ),
    };

    const byBarcode = await quickBarcodeLookup(lookupActor, { barcode: "6299999888777" });
    expect(byBarcode.product.id).toBe(806);
    expect(byBarcode.product.isActive).toBe(false);

    const byDirectId = await quickBarcodeLookup(lookupActor, {
      productId: 806,
      variantId: 806,
      barcode: "6299999888777",
    });
    expect(byDirectId.product.id).toBe(806);
    expect(byDirectId.product.unitId).toBe(806);

    const saved = await quickSaveBarcodeProductImage(saveActor, {
      productId: 806,
      variantId: 806,
      barcode: "6299999888777",
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });
    expect(saved.success).toBe(true);
    expect(saved.jobId).toBeGreaterThan(0);
  });

  it("keeps campaign jobs out of quick-capture cohorts and never reuses already-approved quick cohort slots", async () => {
    await db().insert(s.productStudioCampaigns).values({
      id: 901,
      name: "حملة تصوير موسمية",
      scope: "CUSTOM",
      requiredImages: 2,
      status: "ACTIVE",
      branchId: 1,
      createdBy: 101,
    });
    await db().insert(s.productImageJobs).values({
      id: 9001,
      productId: 801,
      variantId: 801,
      unitId: 801,
      barcode: "6291100223344",
      campaignId: 901,
      branchId: 1,
      assignedTo: 102,
      assignedBy: 101,
      status: "ASSIGNED",
      priority: "NORMAL",
      activeSlot: 1,
      templateVersion: 1,
    });

    const firstQuick = await quickSaveBarcodeProductImage(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });
    const secondQuick = await quickSaveBarcodeProductImage(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });

    // مهمة الحملة يجب أن تبقى خارج مجموعة الالتقاط السريع (`templateVersion = 1`)
    const [campaignJobAfter] = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, 9001));
    expect(campaignJobAfter.templateVersion).toBe(1);

    // نعتمد الالتقاط السريع الأوّل ثمّ نرسل التقاطاً سريعاً ثالثاً قبل اعتماد الثاني
    const approvedFirst = await approveStudioTask(manager, firstQuick.jobId);
    const thirdQuick = await quickSaveBarcodeProductImage(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "6291100223344",
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });
    const approvedThird = await approveStudioTask(manager, thirdQuick.jobId);
    const approvedSecond = await approveStudioTask(manager, secondQuick.jobId);

    const [img1] = await db().select().from(s.productImages).where(eq(s.productImages.id, approvedFirst.imageId));
    const [img2] = await db().select().from(s.productImages).where(eq(s.productImages.id, approvedSecond.imageId));
    const [img3] = await db().select().from(s.productImages).where(eq(s.productImages.id, approvedThird.imageId));

    expect(img1.isPrimary).toBe(true);
    expect(img1.sortOrder).toBe(0);
    expect(img2.isPrimary).toBe(false);
    expect(img2.sortOrder).toBe(1);
    expect(img3.isPrimary).toBe(false);
    expect(img3.sortOrder).toBe(2);
  });

  it("uses normalized barcode matching when resolving direct-ID units with internal spaces or aliases", async () => {
    await db().insert(s.productUnits).values({
      id: 807,
      variantId: 801,
      unitName: "علبة",
      barcode: "1  0172",
      conversionFactor: "6",
      isBaseUnit: false,
      isActive: false,
    });

    // المصوّر يُرفض لأنّ الوحدة المطابقة للباركود المطبَّع ("10172" ≡ "1  0172") موقوفة
    await expect(
      quickBarcodeLookup(photographer, {
        productId: 801,
        variantId: 801,
        barcode: "10172",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      quickSaveBarcodeProductImage(photographer, {
        productId: 801,
        variantId: 801,
        barcode: "10172",
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // المدير يرى الوحدة المطابقة بالمعرّف 807 رغم اختلاف المسافات الداخلية
    const managerLookup = await quickBarcodeLookup(manager, {
      productId: 801,
      variantId: 801,
      barcode: "10172",
    });
    expect(managerLookup.product.unitId).toBe(807);
    expect(managerLookup.product.unitName).toBe("علبة");

    // وحدة بلا باركود أساسي ولكن لها باركود بديل في productUnitBarcodes
    await db().insert(s.productUnits).values({
      id: 808,
      variantId: 801,
      unitName: "كرتونة",
      barcode: null,
      conversionFactor: "24",
      isBaseUnit: false,
      isActive: true,
    });
    await db().insert(s.productUnitBarcodes).values({
      productUnitId: 808,
      barcode: "ALIAS-BOX-808",
      normalizedBarcode: "ALIAS-BOX-808",
    });

    const aliasOnlyLookup = await quickBarcodeLookup(photographer, {
      productId: 801,
      variantId: 801,
      barcode: "ALIAS-BOX-808",
    });
    expect(aliasOnlyLookup.product.unitId).toBe(808);
    expect(aliasOnlyLookup.product.unitName).toBe("كرتونة");
    expect(aliasOnlyLookup.product.barcode).toBe("ALIAS-BOX-808");
  });
});

describe("getAiStudioConfig", () => {
  it("exposes both AI and PRO readiness states", async () => {
    const configInitial = await getAiStudioConfig();
    expect(configInitial).toMatchObject({
      aiAvailable: false,
      proAvailable: false,
      hasAiKey: false,
      hasProKey: false,
      cryptoReady: true,
    });

    await updateAiImageStudioSettings({ aiKey: "GEMINI_KEY_ABC", aiEnabled: true }, 101);
    await updateImageStudioSettings({ removebgKey: "REMOVEBG_KEY_XYZ", proEnabled: true }, 101);

    const configReady = await getAiStudioConfig();
    expect(configReady).toMatchObject({
      aiAvailable: true,
      aiEnabled: true,
      hasAiKey: true,
      proAvailable: true,
      proEnabled: true,
      hasProKey: true,
      cryptoReady: true,
    });
  });
});

describe("quickAiTransform", () => {
  it("rejects with BAD_REQUEST if imageDataUrl is invalid", async () => {
    await expect(
      quickAiTransform(photographer, { imageDataUrl: "invalid-base64" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("falls back safely to LOCAL_FLATTEN when AI key is missing or disabled", async () => {
    const result = await quickAiTransform(photographer, { imageDataUrl: PNG_1X1, mode: "AI" });
    expect(result).toMatchObject({
      provider: "LOCAL_FLATTEN",
      fallbackApplied: true,
    });
  });

  it("rejects with PRECONDITION_FAILED when REMOVEBG key is missing or disabled", async () => {
    await expect(
      quickAiTransform(photographer, { imageDataUrl: PNG_1X1, mode: "REMOVEBG" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  it("transforms image via AI (Gemini) when runtime is configured", async () => {
    await updateAiImageStudioSettings({ aiKey: "AI_KEY_TEST_12345" }, 101);
    await updateAiImageStudioSettings({ aiEnabled: true }, 101);

    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "enhanced image" },
                  { inlineData: { mimeType: "image/png", data: "VEVTVF9BSV9JTUFHRQ==" } },
                ],
              },
              finishReason: "STOP",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fakeFetch);

    const result = await quickAiTransform(photographer, {
      imageDataUrl: PNG_1X1,
      mode: "AI",
      productId: 801,
      barcode: "6291100223344",
    });

    expect(result.provider).toBe("GEMINI");
    expect(result.imageDataUrl).toBe("data:image/png;base64,VEVTVF9BSV9JTUFHRQ==");
    expect(fakeFetch).toHaveBeenCalled();
  });

  it("transforms image via REMOVEBG when service is configured", async () => {
    await updateImageStudioSettings({ removebgKey: "REMOVEBG_KEY_TEST_12345" }, 101);
    await updateImageStudioSettings({ proEnabled: true }, 101);

    const fakeCutout = Buffer.from("FAKE_CUTOUT_PNG_BYTES");
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(fakeCutout, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "X-Credits-Charged": "1",
          "X-Width": "100",
          "X-Height": "100",
        },
      }),
    );
    vi.stubGlobal("fetch", fakeFetch);

    const result = await quickAiTransform(photographer, {
      imageDataUrl: PNG_1X1,
      mode: "REMOVEBG",
      productId: 801,
      barcode: "6291100223344",
    });

    expect(result.provider).toBe("REMOVEBG");
    expect(result.imageDataUrl).toBe(`data:image/png;base64,${fakeCutout.toString("base64")}`);
    expect(fakeFetch).toHaveBeenCalled();
  });

  it("resolves AIM-prefixed scanner payload, unique SKU barcode fallback, and multi-token manual search", async () => {
    // 1. AIM prefix ]E0 on registered barcode
    const aimLookup = await quickBarcodeLookup(photographer, { barcode: "]E06291100223344" });
    expect(aimLookup.found).toBe(true);
    expect(aimLookup.product.id).toBe(801);

    // 2. Product where factory barcode was stored in SKU while unit barcode is empty
    await db().insert(s.products).values({
      id: 890,
      name: "دفتر ملاحظات سلك 100 ورقة",
      brand: "Papco",
      modelName: "A4-Spiral",
      categoryId: 50,
      isActive: true,
      isService: false,
    });
    await db().insert(s.productVariants).values({
      id: 890,
      productId: 890,
      variantName: "غلاف أزرق",
      sku: "6266680000196",
      costPrice: "1500",
      isActive: true,
    });
    await db().insert(s.productUnits).values({
      id: 890,
      variantId: 890,
      unitName: "قطعة",
      barcode: null,
      conversionFactor: "1",
      isBaseUnit: true,
      isActive: true,
    });

    const skuFallback = await quickBarcodeLookup(photographer, { barcode: "6266680000196" });
    expect(skuFallback.found).toBe(true);
    expect(skuFallback.product.id).toBe(890);
    expect(skuFallback.product.unitId).toBe(890);

    // 3. Multi-token manual search across non-adjacent words + brand/model returns real SKU
    const multiWordSearch = await quickBarcodeLookup(photographer, { search: "دفتر سلك" });
    expect("searchResults" in multiWordSearch).toBe(true);
    if ("searchResults" in multiWordSearch) {
      expect(
        multiWordSearch.searchResults.some(
          (r) => r.productId === 890 && r.sku === "6266680000196",
        ),
      ).toBe(true);
    }

    const modelSearch = await quickBarcodeLookup(photographer, { search: "Papco Spiral" });
    expect("searchResults" in modelSearch).toBe(true);
    if ("searchResults" in modelSearch) {
      expect(modelSearch.searchResults.some((r) => r.productId === 890)).toBe(true);
    }

    // 4. Second variant matched by color + inactive lowest-ID unit does not leak inactive unit barcode
    await db().insert(s.productVariants).values({
      id: 891,
      productId: 890,
      variantName: "غلاف ثاني",
      color: "زمردي",
      sku: "PAPCO-EMERALD",
      costPrice: "1500",
      isActive: true,
    });
    await db().insert(s.productUnits).values([
      {
        id: 891,
        variantId: 891,
        unitName: "رزمة قديمة",
        barcode: "6290000999888",
        conversionFactor: "10",
        isBaseUnit: false,
        isActive: false,
      },
      {
        id: 892,
        variantId: 891,
        unitName: "قطعة",
        barcode: null,
        conversionFactor: "1",
        isBaseUnit: true,
        isActive: true,
      },
    ]);

    const colorSearch = await quickBarcodeLookup(photographer, { search: "دفتر زمردي" });
    expect("searchResults" in colorSearch).toBe(true);
    if ("searchResults" in colorSearch) {
      const match890 = colorSearch.searchResults.find((r) => r.productId === 890);
      expect(match890?.variantId).toBe(891);
      expect(match890?.barcode).toBeNull();
    }
  });

  it("expands sibling variants, matches bilingual model+color queries, rejects GS1 prefix collisions, and enforces branchId on quickSave", async () => {
    await db().insert(s.products).values({
      id: 895,
      name: "مساحة panter E140",
      brand: "panter",
      modelName: "E140",
      categoryId: 50,
      isActive: true,
      isService: false,
    });
    await db().insert(s.productVariants).values([
      {
        id: 8951,
        productId: 895,
        variantName: null,
        color: "ازرق",
        sku: "PR-PANTERE140-P09N",
        costPrice: "500",
        isActive: true,
      },
      {
        id: 8952,
        productId: 895,
        variantName: null,
        color: "أحمر",
        sku: "PR-PANTERE140-RED",
        costPrice: "500",
        isActive: true,
      },
    ]);
    await db().insert(s.productUnits).values([
      {
        id: 8951,
        variantId: 8951,
        unitName: "قطعة",
        barcode: "6266680000189",
        conversionFactor: "1",
        isBaseUnit: true,
        isActive: true,
      },
      {
        id: 8952,
        variantId: 8952,
        unitName: "قطعة",
        barcode: null,
        conversionFactor: "1",
        isBaseUnit: true,
        isActive: true,
      },
    ]);

    // 1. Shared GS1 EAN-13 prefix must NEVER fuzzy/prefix match an unregistered sibling barcode
    await expect(
      quickBarcodeLookup(photographer, { barcode: "6266680000226" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 2. Manual search by model returns BOTH sibling variants with color display labels (never collapsed to 1)
    const modelSearch = await quickBarcodeLookup(photographer, { search: "E140" });
    expect("searchResults" in modelSearch).toBe(true);
    if ("searchResults" in modelSearch) {
      const e140Rows = modelSearch.searchResults.filter((r) => r.productId === 895);
      expect(e140Rows).toHaveLength(2);
      expect(e140Rows.map((r) => r.variantId)).toEqual([8951, 8952]);
      expect(e140Rows.map((r) => r.variantName)).toEqual(["ازرق", "أحمر"]);
    }

    // 3. Bilingual query ("E140 BLUE" / "E140 RED") narrows to the exact color variant
    const blueSearch = await quickBarcodeLookup(photographer, { search: "E140 BLUE" });
    expect("searchResults" in blueSearch).toBe(true);
    if ("searchResults" in blueSearch) {
      expect(blueSearch.searchResults.map((r) => r.variantId)).toEqual([8951]);
    }
    const redSearch = await quickBarcodeLookup(photographer, { search: "E140 RED" });
    expect("searchResults" in redSearch).toBe(true);
    if ("searchResults" in redSearch) {
      expect(redSearch.searchResults.map((r) => r.variantId)).toEqual([8952]);
    }

    // 3b. Inactive color variant does not leak non-matching active siblings for non-manager search
    await db().insert(s.productVariants).values({
      id: 8953,
      productId: 895,
      variantName: null,
      color: "أبيض",
      sku: "PR-PANTERE140-WHT",
      costPrice: "500",
      isActive: false,
    });
    const inactiveColorSearch = await quickBarcodeLookup(photographer, { search: "E140 WHITE" });
    expect("searchResults" in inactiveColorSearch).toBe(true);
    if ("searchResults" in inactiveColorSearch) {
      expect(inactiveColorSearch.searchResults.filter((r) => r.productId === 895)).toEqual([]);
    }

    // 4. Multi-variant modelName lookup rejects ambiguity with CONFLICT rather than guessing a color
    await expect(
      quickBarcodeLookup(photographer, { barcode: "E140" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 5. quickSave resolves branchId from user DB row if omitted on actor, and rejects branchless non-cross-branch actors
    await db().insert(s.users).values({
      id: 109,
      openId: "quick-photo-nobranch",
      name: "مصور بلا فرع",
      role: "print_operator",
      branchId: null,
    });
    const noBranchActor: ProductStudioActor = {
      userId: 109,
      branchId: null,
      role: "print_operator",
    };
    await expect(
      quickSaveBarcodeProductImage(noBranchActor, {
        productId: 895,
        variantId: 8952,
        barcode: null,
        originalDataUrl: PNG_1X1,
        processedDataUrl: PNG_1X1,
        thumbnailDataUrl: WEBP_1X1,
        mode: "FLATTEN",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const actorWithoutCachedBranch: ProductStudioActor = {
      userId: 102,
      branchId: null,
      role: "print_operator",
    };
    const saved = await quickSaveBarcodeProductImage(actorWithoutCachedBranch, {
      productId: 895,
      variantId: 8952,
      barcode: null,
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });
    const [createdJob] = await db()
      .select()
      .from(s.productImageJobs)
      .where(eq(s.productImageJobs.id, saved.jobId));
    expect(createdJob.branchId).toBe(1);
  });
});

