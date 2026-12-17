import { describe, expect, it } from "vitest";
import { canonicalIraqiMobile, normalizeIraqPhoneE164 } from "../../lib/phone";
import {
  checkStockThresholdsSanity,
  checkVariantSanity,
} from "../../../shared/priceSanity";
import { assertCostChangeReasonOrThrow } from "../catalog/productUpdateGuards";
import { classifyQuery, canSeeType } from "../globalSearchService";
import {
  buildUpdateProductPayload,
  productFormModelFromDocument,
  validateProductForm,
  type ProductEditDocument,
} from "../../../client/src/components/form/product/productFormModel";

describe("PR2 — Catalog, Units, Phone Normalization, Sanity & Global Search", () => {
  it("strips redundant trunk 0 after 964 in Iraqi phone numbers", () => {
    expect(canonicalIraqiMobile("+96407701234567")).toBe("+9647701234567");
    expect(canonicalIraqiMobile("0096407801234567")).toBe("+9647801234567");
    expect(canonicalIraqiMobile("96407901234567")).toBe("+9647901234567");
    expect(normalizeIraqPhoneE164("+964 0770 123 4567")).toBe("+9647701234567");
    expect(normalizeIraqPhoneE164("00964-0750-111-2233")).toBe("+9647501112233");
  });

  it("flags wholesale above retail, pack price contradictions, and minStock > reorderPoint", () => {
    const issues = checkVariantSanity("500", [
      {
        unitName: "قطعة",
        conversionFactor: "1",
        isBaseUnit: true,
        retail: "1000",
        wholesale: "1200",
        government: null,
      },
      {
        unitName: "درزن",
        conversionFactor: "12",
        isBaseUnit: false,
        retail: "13000",
        wholesale: null,
        government: null,
      },
    ]);
    expect(issues.some((i) => i.code === "wholesale_above_retail")).toBe(true);
    expect(issues.some((i) => i.code === "pack_above_sum_of_pieces")).toBe(true);

    const lowPackIssues = checkVariantSanity("50", [
      {
        unitName: "قطعة",
        conversionFactor: "1",
        isBaseUnit: true,
        retail: "1000",
      },
      {
        unitName: "باكيت",
        conversionFactor: "12",
        isBaseUnit: false,
        retail: "1000",
      },
    ]);
    expect(lowPackIssues.some((i) => i.code === "pack_price_not_above_piece")).toBe(true);

    expect(checkStockThresholdsSanity(20, 10)[0]?.code).toBe("min_stock_above_reorder_point");
    expect(checkStockThresholdsSanity(5, 10)).toEqual([]);
    expect(checkStockThresholdsSanity(10, 0)).toEqual([]);
  });

  it("exempts sole Owner (actorIsOwner=true) from second-manager password on catastrophic cost edits while keeping mandatory reason", () => {
    expect(() =>
      assertCostChangeReasonOrThrow("SKU-1", "100", "2000", "قصير", {
        actorUserId: 1,
        actorIsOwner: true,
      }),
    ).toThrow();

    expect(() =>
      assertCostChangeReasonOrThrow(
        "SKU-1",
        "100",
        "2000",
        "تصحيح تكلفة إدخال خاطئة من المالك مباشرة",
        { actorUserId: 1, actorIsOwner: true },
      ),
    ).not.toThrow();

    expect(() =>
      assertCostChangeReasonOrThrow(
        "SKU-1",
        "100",
        "2000",
        "تصحيح تكلفة إدخال خاطئة من مدير الفرع",
        { actorUserId: 2, actorIsOwner: false, approvedByManagerId: null },
      ),
    ).toThrow();
  });

  it("classifies QUO-, ORD-, CN-, SINV-, VCH-, RV-, PV- as DOC_NUMBER and enforces RBAC on new globalSearch scopes", () => {
    for (const q of [
      "QUO-10025",
      "ORD-2612-0041",
      "CN-1-20261217-0005",
      "SINV-8812",
      "VCH-1009",
      "RV-1-20261217-0001",
      "PV-1-20261217-0002",
    ]) {
      expect(classifyQuery(q).kind).toBe("DOC_NUMBER");
    }

    expect(canSeeType("cashier", "SUPPLIER_INVOICE")).toBe(false);
    expect(canSeeType("cashier", "VOUCHER")).toBe(false);
    expect(canSeeType("manager", "SUPPLIER_INVOICE")).toBe(true);
    expect(canSeeType("accountant", "VOUCHER")).toBe(true);
    expect(canSeeType("manager", "ONLINE_ORDER")).toBe(true);
    expect(canSeeType("manager", "DELIVERY_CONSIGNMENT")).toBe(true);
  });

  it("hydrates defaultMin, preserves legacy null stockUsage, and honors actorIsOwner in productFormModel", () => {
    const doc: ProductEditDocument = {
      id: 99,
      name: "ورق A4 مزدوج",
      productType: null,
      brand: null,
      modelName: null,
      description: null,
      internalName: null,
      storeTitle: null,
      seoTitle: null,
      shortTitle: null,
      posLabel: null,
      invoiceLabel: null,
      marketingCopy: null,
      categoryId: 1,
      isCustomizable: false,
      allowAutoCartRecommendations: true,
      isService: false,
      allowZeroMaterialsWorkOrder: false,
      allowBackorder: false,
      isBundle: false,
      isActive: true,
      stockUsage: null,
      showInStore: true,
      showInReception: false,
      showInPrintPos: false,
      showInQuotations: false,
      showInAdvancedSales: false,
      isConsignment: false,
      consignorId: null,
      consignorName: null,
      unitTemplate: [
        {
          unitName: "رزمة",
          conversionFactor: "1",
          isBaseUnit: true,
          isStoreSaleUnit: true,
          retail: "6000.00",
          wholesale: "",
          government: "",
        },
      ],
      variants: [
        {
          id: 501,
          sku: "A4-500",
          variantKind: "VARIANT",
          variantName: null,
          color: null,
          colorHex: null,
          size: null,
          costPrice: "400.00",
          baseRetail: "6000.00",
          reorderPoint: 25,
          minStock: 12,
          isActive: true,
          unitBarcodes: {},
          units: [],
          stockByBranch: {},
          image: null,
          imageDisplayUrl: null,
        },
      ],
      images: [],
    };

    const model = productFormModelFromDocument(doc);
    expect(model.defaultMin).toBe("12");
    expect(model.preserveNullStockUsage).toBe(true);

    const payload = buildUpdateProductPayload(model, 99);
    expect(payload.stockUsage).toBeNull();
    expect(payload.showInStore).toBe(true);

    const catastrophicEdit = {
      ...model,
      costPrice: "4500.00",
      costChangeReason: "تصحيح تكلفة الرزمة الكاملة بدلاً من الدفتر",
    };
    expect(validateProductForm(catastrophicEdit, { actorIsOwner: false }).length).toBeGreaterThan(0);
    expect(validateProductForm(catastrophicEdit, { actorIsOwner: true })).toEqual([]);
  });
});
