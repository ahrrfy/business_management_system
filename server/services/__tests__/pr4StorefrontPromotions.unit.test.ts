import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateStorefrontProductEligibility,
  evaluateStorefrontUnitEligibility,
} from "../storefrontEligibilityService";
import { expandCategorySubtreeIds } from "../catalog/categoryTree";
import { reserveCouponForOnlineOrder, type LockedCoupon } from "../couponService";
import { updateCrmCouponProgramTx } from "../crm/crmRouterOperations";
import {
  snapshotToEngineRules,
  type PromotionRuleSnapshot,
} from "../salesPromotionService";
import { evaluateCartPromotions } from "../../../shared/promotionEngine";
import {
  addStorefrontCartLines,
  resolveReplacedCartLineKey,
  type CartLine,
} from "../../../client/src/components/storefront/storefrontCartMath";
import {
  extractBroadcastMakerIds,
  stripBroadcastSegmentMeta,
} from "../whatsapp/broadcastService";
import {
  __clearCustomizationLogoCacheForTests,
  rememberCustomizationLogoDataUrl,
} from "../../../client/src/components/storefront/storefrontCustomizationUpload";
import {
  computeSelectedStorefrontCustomization,
  deriveInitialCustomizerStudioState,
  STOREFRONT_PREVIEW_CUSTOMIZATION_TEMPLATE,
  getStorefrontCustomizationConfig,
} from "../../../client/src/components/storefront/storefrontCustomizationModel";
import {
  dateOnly,
  localDateTime,
} from "../../../client/src/components/salesPipeline/pipelineFormSession";
import { couponPrograms, crmCampaigns, promotions } from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";

describe("PR4 — Storefront allowBackorder, Category Tree Inheritance, Coupon Revival & Customization Edit", () => {
  it("marks allowBackorder units and products available on Storefront even when stockBase is 0 or missing", () => {
    const unitZeroStock = evaluateStorefrontUnitEligibility({
      isActive: true,
      isStoreSaleUnit: true,
      allowBackorder: true,
      retailPrice: "15000.00",
      conversionFactor: "1",
      stockBase: 0,
      availableBase: 0,
    });
    expect(unitZeroStock.publishable).toBe(true);
    expect(unitZeroStock.available).toBe(true);
    expect(unitZeroStock.reasons).toEqual([]);

    const unitUnpricedBackorder = evaluateStorefrontUnitEligibility({
      isActive: true,
      isStoreSaleUnit: true,
      allowBackorder: true,
      retailPrice: null,
      conversionFactor: "1",
      stockBase: 0,
      availableBase: 0,
    });
    expect(unitUnpricedBackorder.publishable).toBe(false);
    expect(unitUnpricedBackorder.available).toBe(false);
    expect(unitUnpricedBackorder.reasons).toContain("NO_RETAIL_PRICE");

    const productBackorder = evaluateStorefrontProductEligibility({
      isActive: true,
      isService: false,
      allowBackorder: true,
      showInStore: true,
      stockUsage: "SALE_ONLY",
      categoryVisible: true,
      variants: [
        {
          isActive: true,
          units: [
            {
              isActive: true,
              isStoreSaleUnit: true,
              retailPrice: "25000.00",
              conversionFactor: "12",
              stockBase: null,
              availableBase: 0,
            },
          ],
        },
      ],
    });
    expect(productBackorder.publishable).toBe(true);
    expect(productBackorder.available).toBe(true);
    expect(productBackorder.reasons).toEqual([]);
  });

  it("expands parent categories across active store-visible descendants with cycle safety", async () => {
    const mockRows = [
      { id: 10, parentId: null, isActive: true, showInStore: true },
      { id: 11, parentId: 10, isActive: true, showInStore: true },
      { id: 12, parentId: 11, isActive: true, showInStore: true },
      { id: 13, parentId: 10, isActive: true, showInStore: false },
      { id: 14, parentId: 10, isActive: false, showInStore: true },
      // Cycle guard check: 20 <-> 21
      { id: 20, parentId: 21, isActive: true, showInStore: true },
      { id: 21, parentId: 20, isActive: true, showInStore: true },
    ];
    const stubDb = {
      select: () => ({
        from: async () => mockRows,
      }),
    } as unknown as DB;

    const allActiveSubtree = await expandCategorySubtreeIds(stubDb, [10]);
    expect(allActiveSubtree).toEqual([10, 11, 12, 13]);

    const storeVisibleSubtree = await expandCategorySubtreeIds(stubDb, [10], {
      storeVisibleOnly: true,
    });
    expect(storeVisibleSubtree).toEqual([10, 11, 12]);

    const cyclicSubtree = await expandCategorySubtreeIds(stubDb, [20]);
    expect(cyclicSubtree).toEqual([20, 21]);
  });

  it("revives a RELEASED coupon reservation in-place on order reactivation instead of failing uq_coupon_reservation_order", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const inserts: Array<Record<string, unknown>> = [];
    const stubTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => [{ id: 77, status: "RELEASED" as const }],
            }),
          }),
        }),
      }),
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          updates.push(payload);
          return {
            where: async () => ({ affectedRows: 1 }),
          };
        },
      }),
      insert: () => ({
        values: async (payload: Record<string, unknown>) => {
          inserts.push(payload);
          return { insertId: 99 };
        },
      }),
    } as unknown as Tx;

    const locked: LockedCoupon = {
      couponId: 5,
      programId: 3,
      promotionId: 2,
      code: "WELCOME10",
      perCouponLimit: 1,
      customerId: null,
      programName: "ترحيب",
    };

    const expiresAt = new Date("2026-12-20T12:00:00.000Z");
    await reserveCouponForOnlineOrder(stubTx, locked, {
      onlineOrderId: 501,
      customerId: 88,
      branchId: 1,
      discountAmount: "5000.00",
      expiresAt,
    });

    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      couponId: 5,
      programId: 3,
      customerId: 88,
      branchId: 1,
      discountAmount: "5000.00",
      status: "ACTIVE",
      releasedAt: null,
      releaseReason: null,
    });
  });

  it("recomputes customization selections and priceDelta cleanly when editing a customized cart line", () => {
    const config = getStorefrontCustomizationConfig(
      true,
      "PRINT",
      STOREFRONT_PREVIEW_CUSTOMIZATION_TEMPLATE,
    );
    expect(config).not.toBeNull();
    const visible = config!.fields.filter((f) =>
      ["service", "packaging", "message"].includes(f.fieldKey),
    );
    const result = computeSelectedStorefrontCustomization(
      config,
      visible,
      {
        service: "text",
        packaging: "gift",
        message: "مبارك التخرج",
      },
      { templateId: 0, kind: "PRINT", values: {} },
    );
    expect(result).toBeDefined();
    expect(result?.values).toEqual({
      service: "text",
      packaging: "gift",
      message: "مبارك التخرج",
    });
    expect(result?.selections?.map((s) => s.displayValue)).toEqual([
      "اسم أو عبارة",
      "تغليف هدية",
      "مبارك التخرج",
    ]);
    expect(result?.priceDelta).toBe("0.00");
  });

  it("synchronizes couponPrograms edits (name, validTo, campaignId) with the backing promotions row inside the same transaction", async () => {
    const tableUpdates: Array<{ table: unknown; payload: Record<string, unknown> }> = [];
    let couponProgramSelectCount = 0;

    const stubTx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === couponPrograms) {
              couponProgramSelectCount += 1;
              if (couponProgramSelectCount === 1) {
                return {
                  for: () => ({
                    limit: async () => [
                      {
                        id: 41,
                        promotionId: 88,
                        branchId: 1,
                        status: "ACTIVE",
                        name: "عرض قديم",
                        validFrom: new Date("2026-12-01T00:00:00.000Z"),
                        validTo: new Date("2026-12-10T00:00:00.000Z"),
                        campaignId: 7,
                      },
                    ],
                  }),
                };
              }
              return Promise.resolve([]);
            }
            if (table === crmCampaigns) {
              return {
                limit: async () => [
                  {
                    id: 12,
                    branchId: 1,
                    status: "ACTIVE",
                  },
                ],
              };
            }
            if (table === promotions) {
              return {
                for: () => ({
                  limit: async () => [
                    {
                      id: 88,
                      applicationMode: "COUPON",
                      effectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
                      effectiveTo: new Date("2026-12-10T00:00:00.000Z"),
                      campaignId: 7,
                      isActive: true,
                    },
                  ],
                }),
              };
            }
            return Promise.resolve([]);
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (payload: Record<string, unknown>) => {
          tableUpdates.push({ table, payload });
          return {
            where: async () => ({ affectedRows: 1 }),
          };
        },
      }),
    } as unknown as Tx;

    const actor = {
      id: 1,
      role: "admin",
      branchId: 1,
      audit: { userId: 1, userName: "Admin", ipAddress: "127.0.0.1" },
    };

    await updateCrmCouponProgramTx(stubTx, actor, {
      programId: 41,
      name: "  برنامج محدّث  ",
      validTo: "2026-12-31",
      campaignId: 12,
    });

    expect(tableUpdates).toHaveLength(2);
    expect(tableUpdates[0]?.table).toBe(couponPrograms);
    expect(tableUpdates[0]?.payload).toEqual({
      name: "برنامج محدّث",
      validTo: new Date("2026-12-31"),
      campaignId: 12,
    });
    expect(tableUpdates[1]?.table).toBe(promotions);
    expect(tableUpdates[1]?.payload).toEqual({
      name: "برنامج محدّث",
      effectiveTo: new Date("2026-12-31"),
      campaignId: 12,
      isActive: true,
    });

    // Clearing campaignId sets null on both couponPrograms and promotions
    tableUpdates.length = 0;
    couponProgramSelectCount = 0;
    await updateCrmCouponProgramTx(stubTx, actor, {
      programId: 41,
      name: "بلا حملة",
      validTo: null,
      campaignId: null,
    });
    expect(tableUpdates).toHaveLength(2);
    expect(tableUpdates[0]?.payload).toMatchObject({ validTo: null, campaignId: null });
    expect(tableUpdates[1]?.payload).toMatchObject({ effectiveTo: null, campaignId: null });
  });

  it("formats scheduled broadcast drafts in local time and coupon expiry Dates as YYYY-MM-DD", () => {
    const savedIso = "2026-12-20T09:00:00.000Z";
    const localInput = localDateTime(savedIso);
    expect(localInput).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    // Round-tripping through Date(localInput) preserves the exact scheduled instant in the current timezone
    expect(new Date(localInput).toISOString()).toBe(savedIso);

    // Simulated Baghdad UTC+3 offset (-180 minutes): 09:00Z must render 12:00 local, not 09:00
    const baghdadDate = new Date(savedIso);
    Object.defineProperty(baghdadDate, "getTimezoneOffset", {
      value: () => -180,
    });
    expect(localDateTime(baghdadDate)).toBe("2026-12-20T12:00");

    // SuperJSON Date from Drizzle date("validTo") formats to YYYY-MM-DD instead of "Sun Dec 20"
    expect(dateOnly(new Date("2026-12-20T00:00:00.000Z"))).toBe("2026-12-20");
    expect(dateOnly("2026-12-20")).toBe("2026-12-20");
    expect(dateOnly(null)).toBe("");

    const waSource = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/WaBroadcasts.tsx"),
      "utf8",
    );
    expect(waSource).toContain("localDateTime(initialDraft.scheduledAt)");
    expect(waSource).not.toMatch(/initialDraft\.scheduledAt\)\.toISOString\(\)\.slice\(0,\s*16\)/);

    const couponsSource = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Coupons.tsx"),
      "utf8",
    );
    expect(couponsSource).toContain("validTo: dateOnly(program.validTo)");
  });

  it("hydrates StorefrontCustomizerStudio from saved line customization so text edits preserve uploaded logoAssetKey", () => {
    __clearCustomizationLogoCacheForTests();
    const cachedDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    rememberCustomizationLogoDataUrl(
      "customizer/t1/logo/company-seal.png",
      cachedDataUrl,
    );
    const config = getStorefrontCustomizationConfig(
      true,
      "PRINT",
      STOREFRONT_PREVIEW_CUSTOMIZATION_TEMPLATE,
    )!;
    const hydrated = deriveInitialCustomizerStudioState(
      {
        templateId: config.id,
        kind: "PRINT",
        logoAssetKey: "customizer/t1/logo/company-seal.png",
        previewAssetKey: "customizer/t1/preview/proof-v1.png",
        values: {
          service: "full",
          message: "شركة الرؤية | السطر الثاني: المدير التنفيذي | الخط: خط أميري الكلاسيكي | اللون: كحلي فاخر (#1E3A8A)",
          designFile: "seal.png",
        },
        secondaryText: "المدير التنفيذي",
        fontFamily: "خط أميري الكلاسيكي",
        textColor: "كحلي فاخر (#1E3A8A)",
      },
      config.fields,
    );

    expect(hydrated).toEqual({
      customText: "شركة الرؤية",
      secondaryText: "المدير التنفيذي",
      fontFamily: "amiri",
      textColor: "#1E3A8A",
      logoAssetKey: "customizer/t1/logo/company-seal.png",
      logoDataUrl: cachedDataUrl,
      previewAssetKey: "customizer/t1/preview/proof-v1.png",
      logoFileName: "seal.png",
      applied: true,
    });
    __clearCustomizationLogoCacheForTests();

    const studioSource = readFileSync(
      path.resolve(
        process.cwd(),
        "client/src/components/storefront/StorefrontCustomizerStudio.tsx",
      ),
      "utf8",
    );
    expect(studioSource).toContain(": logoAssetKeyRef.current;");
    expect(studioSource).toContain(
      "pendingLogoRef.current?.uploadedAssetKey ?? logoAssetKeyRef.current",
    );
  });

  it("applies allowBackorder to storefront search suggestions and online-order item edits, and aligns server/client order search", () => {
    const searchSuggestionSource = readFileSync(
      path.resolve(process.cwd(), "server/services/storefrontSearchService.ts"),
      "utf8",
    );
    expect(searchSuggestionSource).toContain("state?.allowBackorder === true");

    const fulfillmentServiceSource = readFileSync(
      path.resolve(
        process.cwd(),
        "server/services/storeAdmin/orderFulfillmentService.ts",
      ),
      "utf8",
    );
    expect(fulfillmentServiceSource).toContain(
      "if (requiredBase > available.availableBase && !available.allowBackorder)",
    );
    expect(fulfillmentServiceSource).toContain("like(claimedUsers.name");
    expect(fulfillmentServiceSource).toContain("like(preparedUsers.name");
    expect(fulfillmentServiceSource).toContain("foldArabicSql(claimedUsers.name)");
    expect(fulfillmentServiceSource).toContain("foldArabicSql(preparedUsers.name)");

    const orderFulfillmentPageSource = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/OrderFulfillment.tsx"),
      "utf8",
    );
    expect(orderFulfillmentPageSource).not.toMatch(/localPhoneSuffix10/);
  });

  it("includes non-owner broadcast draft editors in maker-checker approval separation alongside original creator", () => {
    const makers = extractBroadcastMakerIds({
      createdBy: 3,
      segmentJson: {
        customerTypes: ["فرد"],
        branchId: 1,
        __makerUserIds: [2, 3],
      },
    });
    expect(makers).toEqual([3, 2]);
    expect(
      stripBroadcastSegmentMeta({
        customerTypes: ["فرد"],
        branchId: 1,
        __makerUserIds: [2, 3],
      }),
    ).toEqual({
      customerTypes: ["فرد"],
      branchId: 1,
    });

    const broadcastServiceSource = readFileSync(
      path.resolve(process.cwd(), "server/services/whatsapp/broadcastService.ts"),
      "utf8",
    );
    expect(broadcastServiceSource).toContain(
      "if (!isOwnerActor && makerIds.includes(actor.userId))",
    );
    expect(broadcastServiceSource).toContain(
      "...(isOwnerActor ? {} : { createdBy: actor.userId })",
    );
  });

  it("preserves each selected root category as a single required slot in BUNDLE_PRICE ALL_REQUIRED when category subtrees expand", () => {
    // Selected categories: A (10, with child A1 = 11) and B (20)
    const snapshot: PromotionRuleSnapshot = {
      branchId: 1,
      customerTier: "RETAIL",
      todayYmd: "2026-12-20",
      includeStoreManaged: true,
      evaluationChannel: "STORE",
      requiredApplicationMode: "AUTO",
      specificPromotionId: null,
      rules: [
        {
          id: 901,
          name: "باقة القرطاسية (دفاتر + أقلام)",
          type: "BUNDLE_PRICE",
          discountPercent: "0",
          discountAmount: "0",
          maxDiscountAmount: null,
          minOrderSpend: "0",
          freeShipping: true,
          shippingDiscountAmount: "0",
          scope: "CATEGORIES",
          priority: 10,
          minLineAmount: "0",
          channel: "ALL",
          isStoreManaged: false,
          allowBelowCost: false,
          applyToBaseUnitOnly: true,
          activeDays: null,
          effectiveFrom: "2026-12-01",
          effectiveTo: null,
          branchId: null,
          customerTier: null,
          fixedPrice: null,
          bundlePrice: "15000.00",
          bundleMode: "ALL_REQUIRED",
          bundleQuantity: null,
          bogoBuyQuantity: null,
          bogoGetQuantity: null,
          bogoGetDiscountPercent: null,
          tieredMode: null,
          targets: [
            { categoryId: 10, productId: null, variantId: null, productUnitId: null },
            { categoryId: 11, productId: null, variantId: null, productUnitId: null },
            { categoryId: 20, productId: null, variantId: null, productUnitId: null },
          ],
          targetCategoryGroups: [[10, 11], [20]],
          tiers: [],
        },
      ],
    };

    const engineRules = snapshotToEngineRules(snapshot);
    const evalCtx = {
      channel: "STORE" as const,
      todayYmd: "2026-12-20",
      customerTier: "RETAIL",
      branchId: 1,
    };

    // 1 item in root A (10) + 1 item in B (20) -> qualifies without needing a 3rd item from child A1 (11)
    const rootCart = evaluateCartPromotions(
      [
        {
          lineKey: "a-root",
          productId: 1,
          variantId: 11,
          categoryId: 10,
          productUnitId: 111,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
        {
          lineKey: "b-root",
          productId: 2,
          variantId: 22,
          categoryId: 20,
          productUnitId: 222,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
      ],
      engineRules,
      evalCtx,
    );
    expect(rootCart.totalCartDiscount.toFixed(2)).toBe("5000.00");
    expect(rootCart.freeShippingPromotion?.promotionId).toBe(901);

    // 1 item in child A1 (11) + 1 item in B (20) -> also qualifies as satisfying group A + group B
    const childCart = evaluateCartPromotions(
      [
        {
          lineKey: "a-child",
          productId: 3,
          variantId: 33,
          categoryId: 11,
          productUnitId: 333,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
        {
          lineKey: "b-root",
          productId: 2,
          variantId: 22,
          categoryId: 20,
          productUnitId: 222,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
      ],
      engineRules,
      evalCtx,
    );
    expect(childCart.totalCartDiscount.toFixed(2)).toBe("5000.00");
    expect(childCart.freeShippingPromotion?.promotionId).toBe(901);

    // 1 item in A (10) + 1 item in A1 (11) without B (20) -> must NOT satisfy group B
    const missingBCart = evaluateCartPromotions(
      [
        {
          lineKey: "a-root",
          productId: 1,
          variantId: 11,
          categoryId: 10,
          productUnitId: 111,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
        {
          lineKey: "a-child",
          productId: 3,
          variantId: 33,
          categoryId: 11,
          productUnitId: 333,
          isBaseUnit: true,
          unitPrice: "10000.00",
          quantity: 1,
        },
      ],
      engineRules,
      evalCtx,
    );
    expect(missingBCart.totalCartDiscount.toFixed(2)).toBe("0.00");
    expect(missingBCart.freeShippingPromotion ?? null).toBeNull();
  });

  it("clears cart-edit replacement mode when navigating to another product in StorefrontProductDialog", () => {
    const existingCustomLine: CartLine = {
      cartKey: "501:{\"templateId\":12,\"values\":{\"message\":\"درع تكريم\"}}",
      productUnitId: 501,
      productId: 101,
      name: "درع تكريم",
      price: "25000.00",
      imageUrl: null,
      unitName: "قطعة",
      qty: 1,
      stockLimit: 10,
      customization: {
        templateId: 12,
        kind: "PRINT",
        values: { message: "درع تكريم" },
      },
    };
    const cart = new Map<string, CartLine>([
      [existingCustomLine.cartKey, existingCustomLine],
    ]);

    // Same product (101) -> valid replacement key
    expect(
      resolveReplacedCartLineKey(cart, existingCustomLine.cartKey, [
        { productId: 101 },
      ]),
    ).toBe(existingCustomLine.cartKey);

    // Related product (202) navigated inside dialog -> refuses to replace/delete product 101's line!
    expect(
      resolveReplacedCartLineKey(cart, existingCustomLine.cartKey, [
        { productId: 202 },
      ]),
    ).toBeNull();

    const afterAddingRelated = addStorefrontCartLines(cart, [
      {
        productUnitId: 602,
        productId: 202,
        productName: "علبة مخمل",
        imageUrl: null,
        unitName: "قطعة",
        isCustomizable: false,
        effectivePrice: "5000.00",
        quantity: 1,
        stockLimit: 10,
      },
    ]);
    expect(afterAddingRelated.has(existingCustomLine.cartKey)).toBe(true);
    expect(afterAddingRelated.size).toBe(2);

    const storefrontSource = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Storefront.tsx"),
      "utf8",
    );
    expect(storefrontSource).toContain(
      "editingCartKeyRef.current = initLine ? initLine.cartKey : null;",
    );
    expect(storefrontSource).toContain("resolveReplacedCartLineKey(");
  });
});
