import { describe, expect, it } from "vitest";
import {
  evaluateStorefrontProductEligibility,
  evaluateStorefrontUnitEligibility,
} from "../storefrontEligibilityService";
import { expandCategorySubtreeIds } from "../catalog/categoryTree";
import { reserveCouponForOnlineOrder, type LockedCoupon } from "../couponService";
import {
  computeSelectedStorefrontCustomization,
  STOREFRONT_PREVIEW_CUSTOMIZATION_TEMPLATE,
  getStorefrontCustomizationConfig,
} from "../../../client/src/components/storefront/storefrontCustomizationModel";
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
});
