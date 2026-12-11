import { describe, expect, it } from "vitest";
import { D } from "@/lib/money";
import { emptyCustomization } from "@/components/CustomizationDialog";
import {
  prepareReceptionDraftCart,
  reconcileReceptionCartRows,
  updateRestoredReceptionCustomization,
} from "@/lib/receptionWorkspaceState";
import { addPlainCustomizationPiece, canAddPlainCustomizationPiece } from "./cartCustomization";
import {
  allocateProportionalDiscount,
  canCarryReceptionRecipeSelections,
  discountAmountToPct,
  discountPctToAmount,
  effectivePrice,
  formatDiscountPct,
  lineTotal,
  sanitizeReceptionCartLine,
  withReceptionLineDiscount,
  withReceptionLineQty,
  type CartLine,
  type PosRow,
} from "./cartMath";
import { buildDraftPayload } from "./draftPayloadBuilder";
import { freezeReceptionDraftCart } from "./useReceptionCartPromotions";

function customized(qty = 2): CartLine {
  return {
    key: "custom",
    row: {
      variantId: 1, productUnitId: 1, productName: "درع", sku: "AWARD", unitName: "قطعة",
      conversionFactor: "1", price: "10000", stockBase: 10, isCustomizable: true, isService: false,
    } as PosRow,
    qty,
    custom: { ...emptyCustomization("درع"), unitPrice: "2000", customizationText: "شكراً" },
  };
}

describe("فصل القطعة الجاهزة عن تخصيص الاستقبال", () => {
  it("does not subtract the addon twice from a legacy discounted catalog-price reference", () => {
    const source = { ...customized(), origPrice: 10000, disc: 10 };
    expect(addPlainCustomizationPiece([source], source.key, "plain")[0].origPrice).toBe(10000);
  });

  it("discounts the product plus customization and keeps the plain piece undiscounted", () => {
    const discounted = withReceptionLineDiscount(customized(), 10);
    expect(discounted).toMatchObject({ customBasePrice: 10000, origPrice: 12000, disc: 10 });
    expect(effectivePrice(discounted)).toBe(10800);
    expect(addPlainCustomizationPiece([discounted], discounted.key, "plain")[0].origPrice).toBe(10000);
    expect(effectivePrice(withReceptionLineDiscount(discounted, null))).toBe(12000);
    const edited = updateRestoredReceptionCustomization(discounted, { ...discounted.custom!, unitPrice: "3000" });
    expect(effectivePrice(edited)).toBe(11700);
    expect(addPlainCustomizationPiece([edited], edited.key, "plain")[0].origPrice).toBe(10000);
  });

  it("keeps the undiscounted product base through a discounted draft and a catalog price change", () => {
    const source = { ...customized(), customBasePrice: 10000, origPrice: 12000, disc: 10 };
    const payload = buildDraftPayload({ customer: {}, effectiveTier: "RETAIL", channel: "WALK_IN", channelHandle: "", linkedConversationId: null, cart: [source] });
    expect(payload.lines[0].unitPrice).toBe("10800.00");
    const restored = prepareReceptionDraftCart(payload.lines.map((line, index) => ({
      ...line, id: index + 1, printSpec: "printSpec" in line ? line.printSpec : null,
      designImages: "designImages" in line ? line.designImages : null,
    })), [{ ...source.row, price: "50000" }]);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(effectivePrice(restored.cart[0])).toBe(10800);
      const [plain] = addPlainCustomizationPiece(restored.cart, restored.cart[0].key, "plain");
      expect(effectivePrice(plain)).toBe(10000);
      expect(plain).not.toHaveProperty("disc");
    }
  });

  it("blocks an ambiguous old draft without losing its price or guessing a base after editing and resaving", () => {
    const source = customized();
    const legacy = {
      id: 1, quantity: "2", lineKind: "CUSTOM", variantId: 1, productUnitId: 1,
      title: "درع", unitPrice: "10800", designImages: null,
      printSpec: JSON.stringify(source.custom),
    };
    const restored = prepareReceptionDraftCart([legacy], [{ ...source.row, price: "50000" }]);
    if (!restored.ok) throw new Error("expected intact legacy draft");
    const line = restored.cart[0];
    expect(line.customBasePrice).toBeNull();
    expect(effectivePrice(line)).toBe(10800);
    expect(canAddPlainCustomizationPiece(line)).toBe(false);
    expect(addPlainCustomizationPiece(restored.cart, line.key, "plain")).toBe(restored.cart);
    const edited = updateRestoredReceptionCustomization(line, { ...line.custom!, unitPrice: "3000" });
    expect(edited.customBasePrice).toBeNull();
    const payload = buildDraftPayload({ customer: {}, effectiveTier: "RETAIL", channel: "WALK_IN", channelHandle: "", linkedConversationId: null, cart: [edited] });
    expect(JSON.parse(payload.lines[0].printSpec!)).toHaveProperty("customBasePrice", null);
    expect(canAddPlainCustomizationPiece(edited)).toBe(false);
  });

  it("does not infer a product base from an ambiguous historical line total", () => {
    const source = { ...customized(), origPrice: 11000 };
    expect(canAddPlainCustomizationPiece(source)).toBe(false);
    expect(addPlainCustomizationPiece([source], source.key, "plain")).toEqual([source]);
  });

  it("keeps two products and charges customization once", () => {
    const source = customized();
    const next = addPlainCustomizationPiece([source], source.key, "plain");
    expect(next.map((line) => [line.qty, Boolean(line.custom)])).toEqual([[1, false], [1, true]]);
    expect(next.reduce((total, line) => total + lineTotal(line), 0)).toBe(22000);
    expect(source.qty).toBe(2);
  });

  it("preserves chosen recipe variant/color selections when splitting a plain piece from a customized line", () => {
    const selections = [
      {
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
        color: "أسود",
        colorHex: "#111827",
      },
    ];
    const base = customized(2);
    const serviceSource: CartLine = {
      ...base,
      row: { ...base.row, productName: "طباعة كانسون", sku: "CANSON-SVC", isService: true },
      custom: {
        ...base.custom!,
        recipeSelections: selections,
      },
    };
    const [plain, remaining] = addPlainCustomizationPiece([serviceSource], serviceSource.key, "plain");
    expect(plain.custom).toBeUndefined();
    expect(plain.recipeSelections).toEqual(selections);
    expect(remaining.custom?.recipeSelections).toEqual(selections);

    const poisonedStockedSource: CartLine = {
      ...base,
      custom: {
        ...base.custom!,
        recipeSelections: selections,
      },
    };
    const [plainStocked] = addPlainCustomizationPiece(
      [poisonedStockedSource],
      poisonedStockedSource.key,
      "plain-stocked",
    );
    expect(plainStocked.custom).toBeUndefined();
    expect(plainStocked.recipeSelections).toBeUndefined();
  });

  it("adds a plain piece beside a single customized piece", () => {
    const source = customized(1);
    const next = addPlainCustomizationPiece([source], source.key, "plain");
    expect(next[1]).toBe(source);
    expect(next.reduce((total, line) => total + line.qty, 0)).toBe(2);
  });

  it("splits one piece at a time without changing the other customization", () => {
    const source = customized(3);
    const other = { ...customized(1), key: "other", custom: { ...source.custom!, customizationText: "مبارك" } };
    const next = addPlainCustomizationPiece([source, other], source.key, "plain");
    expect(next.map((line) => line.qty)).toEqual([1, 2, 1]);
    expect(next[2]).toBe(other);
    expect(next[1].custom).toBe(source.custom);
  });

  it("uses the historical base price without inheriting discount, coupon or delivery", () => {
    const source = {
      ...customized(), customBasePrice: 9000, origPrice: 11000, disc: 10, couponPriceSnapshot: 8000,
      couponBasePromotion: { promotionId: 3, promotionName: "عرض", promotionEffectivePrice: "7000" },
      row: { ...customized().row, price: "15000", promotionId: 4, promotionName: "كوبون", promotionEffectivePrice: "6000" },
      custom: { ...customized().custom!, hasDelivery: true, deliveryCost: "5000", designImages: [{ id: "img", dataUrl: "data:image/png;base64,AA==", isPrimary: true }] },
    };
    const [plain, remaining] = addPlainCustomizationPiece([source], source.key, "plain");
    expect(effectivePrice(plain)).toBe(9000);
    expect(plain).not.toHaveProperty("disc");
    expect(plain).not.toHaveProperty("couponPriceSnapshot");
    expect(plain).not.toHaveProperty("couponBasePromotion");
    expect(plain).not.toHaveProperty("custom");
    expect(plain.row.promotionEffectivePrice).toBeNull();
    expect(remaining.origPrice).toBe(11000);
    expect(remaining.custom).toBe(source.custom);
  });

  it("does not merge the plain piece into an existing discounted line", () => {
    const source = customized();
    const discounted = { key: "discounted", row: source.row, qty: 1, disc: 20 };
    const next = addPlainCustomizationPiece([discounted, source], source.key, "plain");
    expect(next).toHaveLength(3);
    expect(next[1]).toBe(discounted);
    expect(effectivePrice(next[0])).toBe(10000);
  });

  it("preserves fractional historical prices without subtraction drift", () => {
    const source = { ...customized(), customBasePrice: 10.1, origPrice: 10.3, custom: { ...customized().custom!, unitPrice: "0.2" } };
    expect(addPlainCustomizationPiece([source], source.key, "plain")[0].origPrice).toBe(10.1);
  });

  it.each([
    { manualService: true }, { digital: {} }, { qty: 0 }, { qty: 1.5 },
    { custom: undefined }, { origPrice: 1000 },
  ])("leaves an ineligible line unchanged: %j", (overrides) => {
    const cart = [{ ...customized(), ...overrides } as CartLine];
    expect(addPlainCustomizationPiece(cart, cart[0].key, "plain")).toBe(cart);
  });

  it("preserves independent kinds, quantity and historical prices through draft save and resume", () => {
    const source = { ...customized(), customBasePrice: 9000, origPrice: 11000 };
    const cart = addPlainCustomizationPiece([source], source.key, "plain");
    const payload = buildDraftPayload({ customer: {}, effectiveTier: "RETAIL", channel: "WALK_IN", channelHandle: "", linkedConversationId: null, cart });
    expect(payload.lines.map((line) => [line.lineKind, line.quantity, line.unitPrice])).toEqual([
      ["GOODS", "1", "9000.00"], ["CUSTOM", "1", "11000.00"],
    ]);
    const restored = prepareReceptionDraftCart(payload.lines.map((line, index) => ({
      ...line, id: index + 1, printSpec: "printSpec" in line ? line.printSpec : null,
      designImages: "designImages" in line ? line.designImages : null,
    })), [{ ...source.row, price: "20000" }]);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.cart.map(effectivePrice)).toEqual([9000, 11000]);
      expect(restored.cart.map((line) => Boolean(line.custom))).toEqual([false, true]);
    }
  });

  it("freezes evaluated cart-level promotion prices when saving a reception draft so draft sync retains the discounted total", () => {
    const goodsRow = {
      productId: 5,
      variantId: 50,
      productUnitId: 500,
      productName: "دفتر جامعي",
      sku: "NB-50",
      unitName: "قطعة",
      conversionFactor: "1",
      price: "1000",
      stockBase: 20,
      isCustomizable: false,
      isService: false,
    } as PosRow;
    const evaluatedBogoCart: CartLine[] = [
      {
        key: "bogo-line",
        row: goodsRow,
        qty: 2,
        cartPromo: { promotionId: 9, promotionName: "اشتر 1 واحصل على 1", lineDiscount: "1000.00" },
      },
    ];

    const initialPayload = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: evaluatedBogoCart,
    });
    expect(initialPayload.lines[0]?.unitPrice).toBe("1000.00");
    expect("discountAmount" in initialPayload.lines[0]! ? initialPayload.lines[0]!.discountAmount : undefined).toBe("1000.00");
    expect("promotionId" in initialPayload.lines[0]! ? initialPayload.lines[0]!.promotionId : undefined).toBe(9);
    expect("promotionDiscount" in initialPayload.lines[0]! ? initialPayload.lines[0]!.promotionDiscount : undefined).toBe("1000.00");

    const frozen = freezeReceptionDraftCart(evaluatedBogoCart);
    expect(frozen[0]?.cartPromo).toBeUndefined();
    expect(frozen[0]?.origPrice).toBe(1000);
    expect(frozen[0]?.draftLineDiscount).toBe("1000.00");
    expect(frozen[0]?.draftPromo).toEqual({
      promotionId: 9,
      promotionName: "اشتر 1 واحصل على 1",
      promotionDiscount: "1000.00",
    });
    expect(effectivePrice(frozen[0]!)).toBe(500);
    expect(lineTotal(frozen[0]!)).toBe(1000);

    const syncedPayload = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: frozen,
    });
    expect(syncedPayload.lines[0]?.unitPrice).toBe("1000.00");
    expect("discountAmount" in syncedPayload.lines[0]! ? syncedPayload.lines[0]!.discountAmount : undefined).toBe("1000.00");
    expect("promotionId" in syncedPayload.lines[0]! ? syncedPayload.lines[0]!.promotionId : undefined).toBe(9);
    expect("promotionDiscount" in syncedPayload.lines[0]! ? syncedPayload.lines[0]!.promotionDiscount : undefined).toBe("1000.00");

    // Clearing a plain line discount also clears catalog-equal origPrice marker
    const plainLine: CartLine = { key: "plain-1", row: goodsRow, qty: 1 };
    const discounted = withReceptionLineDiscount(plainLine, 10);
    expect(discounted.origPrice).toBe(1000);
    expect(discounted.disc).toBe(10);
    const cleared = withReceptionLineDiscount(discounted, null);
    expect(cleared.disc).toBeUndefined();
    expect(cleared.origPrice).toBeUndefined();
  });

  it("preserves exact line-level discount precision when a cart discount is not evenly divisible by quantity", () => {
    const goodsRow = {
      productId: 6,
      variantId: 60,
      productUnitId: 600,
      productName: "قلم رصاص",
      sku: "PEN-60",
      unitName: "قطعة",
      conversionFactor: "1",
      price: "1000",
      stockBase: 5000,
      isCustomizable: false,
      isService: false,
      isPrintService: false,
    } as PosRow;
    const cappedCart: CartLine[] = [
      {
        key: "capped-line",
        row: goodsRow,
        qty: 3000,
        cartPromo: { promotionId: 12, promotionName: "خصم مسقوف 1000", lineDiscount: "1000.00" },
      },
    ];

    expect(lineTotal(cappedCart[0]!)).toBe(2_999_000);
    expect(effectivePrice(cappedCart[0]!)).toBe(999.67);

    const initialPayload = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: cappedCart,
    });
    expect(initialPayload.lines[0]?.unitPrice).toBe("1000.00");
    expect("discountAmount" in initialPayload.lines[0]! ? initialPayload.lines[0]!.discountAmount : undefined).toBe("1000.00");

    const frozen = freezeReceptionDraftCart(cappedCart);
    expect(frozen[0]?.cartPromo).toBeUndefined();
    expect(frozen[0]?.origPrice).toBe(1000);
    expect(frozen[0]?.draftLineDiscount).toBe("1000.00");
    expect(lineTotal(frozen[0]!)).toBe(2_999_000);

    const syncedPayload = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: frozen,
    });
    expect(syncedPayload.lines[0]?.unitPrice).toBe("1000.00");
    expect("discountAmount" in syncedPayload.lines[0]! ? syncedPayload.lines[0]!.discountAmount : undefined).toBe("1000.00");

    const restored = prepareReceptionDraftCart(
      [
        {
          id: 77,
          lineKind: "GOODS",
          quantity: "3000.000",
          unitPrice: "1000.00",
          discountAmount: "1000.00",
          variantId: 60,
          productUnitId: 600,
          title: "قلم رصاص (قطعة)",
          printSpec: null,
          designImages: null,
        },
      ],
      [{ ...goodsRow, price: "1250" }],
    );
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(lineTotal(restored.cart[0]!)).toBe(2_999_000);
      const halved = withReceptionLineQty(restored.cart[0]!, 1500);
      expect(halved.draftLineDiscount).toBe("500.00");
      expect(lineTotal(halved)).toBe(1_499_500);
    }
  });

  it("converts between discount amount and percentage cleanly and clamps to maxPct", () => {
    expect(discountAmountToPct(2000, 20000)).toEqual({ pct: 10, clampedAmount: 2000 });
    expect(discountAmountToPct(5000, 20000, 15)).toEqual({ pct: 15, clampedAmount: 3000 });
    expect(discountAmountToPct(5000, 35000, 15)).toEqual({ pct: 14.285714, clampedAmount: 5000 });
    expect(discountPctToAmount(14.285714, 35000)).toBe(5000);
    expect(formatDiscountPct(14.285714)).toBe("14.29");
    expect(formatDiscountPct(10)).toBe("10");

    // Proportional discount allocation across regular, print, and custom work orders
    const shares = allocateProportionalDiscount(D(100), [D(300), D(300), D(300)]);
    expect(shares.map((s) => s.toNumber())).toEqual([33.34, 33.33, 33.33]);
    expect(shares.reduce((sum, s) => sum.plus(s), D(0)).toNumber()).toBe(100);
  });

  it("strips accidental recipeSelections from manual freeform service lines in drafts while preserving catalog service selections", () => {
    const poisonedSelections = [
      {
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
        color: "أسود",
        colorHex: "#111827",
      },
    ];
    const manualLine: CartLine = {
      key: "c-0-1",
      row: {
        variantId: 0,
        productUnitId: 0,
        productName: "خدمة / أمر شغل",
        sku: "SERVICE",
        unitName: "خدمة",
        conversionFactor: "1",
        price: "0",
        stockBase: 0,
        isService: true,
        isPrintService: false,
        isCustomizable: true,
      } as PosRow,
      qty: 1,
      manualService: true,
      customBasePrice: 0,
      custom: {
        ...emptyCustomization("خدمة / أمر شغل"),
        unitPrice: "15000",
        customizationText: "تصميم شعار شركة",
        recipeSelections: poisonedSelections,
      },
    };
    const cansonCatalogLine: CartLine = {
      key: "c-200-2",
      row: {
        productId: 10,
        variantId: 20,
        productUnitId: 200,
        productName: "طباعة كانسون",
        sku: "CANSON-SVC",
        unitName: "خدمة",
        conversionFactor: "1",
        price: "2000",
        stockBase: 0,
        isService: true,
        isPrintService: false,
        isCustomizable: true,
      } as PosRow,
      qty: 1,
      customBasePrice: 2000,
      custom: {
        ...emptyCustomization("طباعة كانسون"),
        unitPrice: "1000",
        customizationText: "طباعة لوحة",
        recipeSelections: poisonedSelections,
      },
    };

    const draft = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: [manualLine, cansonCatalogLine],
    });
    const manualDraftLine = draft.lines[0]!;
    const cansonDraftLine = draft.lines[1]!;
    expect("customizationText" in manualDraftLine ? manualDraftLine.customizationText : null).toBe(
      "تصميم شعار شركة",
    );
    expect("printSpec" in manualDraftLine ? JSON.parse(manualDraftLine.printSpec!).recipeSelections : undefined).toBeUndefined();
    expect("customizationText" in cansonDraftLine ? cansonDraftLine.customizationText : null).toContain(
      "ورق كانسون قياس 50×70: أسود",
    );
    expect("printSpec" in cansonDraftLine ? JSON.parse(cansonDraftLine.printSpec!).recipeSelections : undefined).toHaveLength(1);

    // Also verifies restoring an older manual draft line whose DB printSpec already carried recipeSelections
    const restoredFromPoisonedDb = prepareReceptionDraftCart(
      [
        {
          id: 901,
          lineKind: "CUSTOM",
          quantity: "1",
          unitPrice: "15000.00",
          variantId: null,
          productUnitId: null,
          title: "تصميم شعار شركة",
          printSpec: JSON.stringify({
            ...manualLine.custom,
            recipeSelections: poisonedSelections,
          }),
          designImages: null,
        },
      ],
      [],
    );
    expect(restoredFromPoisonedDb.ok).toBe(true);
    if (restoredFromPoisonedDb.ok) {
      expect(restoredFromPoisonedDb.cart[0]?.manualService).toBe(true);
      expect(restoredFromPoisonedDb.cart[0]?.custom?.recipeSelections).toBeUndefined();
    }

    // استعادة السلة المحلّية من sessionStorage تنظّف البنود اليدوية الملوّثة وتصون البنود الكتالوجية
    const reconciledLocal = reconcileReceptionCartRows(
      [manualLine, cansonCatalogLine],
      [cansonCatalogLine.row],
    );
    expect(reconciledLocal.ok).toBe(true);
    if (reconciledLocal.ok) {
      expect(reconciledLocal.cart[0]?.custom?.recipeSelections).toBeUndefined();
      expect(reconciledLocal.cart[1]?.custom?.recipeSelections).toEqual(poisonedSelections);
    }
  });

  it("strips recipeSelections from non-service catalog items (isService=false, variantId>0) across reconciliation, draft save, and draft restore", () => {
    const poisonedSelections = [
      {
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
        color: "أسود",
        colorHex: "#111827",
      },
    ];
    const awardRow = {
      productId: 50,
      variantId: 105,
      productUnitId: 305,
      productName: "درع تكريم كريستال",
      sku: "AWARD-105",
      unitName: "قطعة",
      conversionFactor: "1",
      price: "25000",
      stockBase: 14,
      isService: false,
      isPrintService: false,
      isCustomizable: true,
    } as PosRow;
    const notebookRow = {
      productId: 51,
      variantId: 106,
      productUnitId: 306,
      productName: "دفتر جامعي",
      sku: "NB-106",
      unitName: "قطعة",
      conversionFactor: "1",
      price: "5000",
      stockBase: 30,
      isService: false,
      isPrintService: false,
      isCustomizable: false,
    } as PosRow;

    const customAwardLine: CartLine = {
      key: "c-305-award",
      row: awardRow,
      qty: 1,
      customBasePrice: 25000,
      custom: {
        ...emptyCustomization("درع تكريم كريستال"),
        unitPrice: "5000",
        customizationText: "نقش ليزر",
        recipeSelections: poisonedSelections,
      },
    };
    const plainGoodsLine: CartLine = {
      key: "d-306-nb",
      row: notebookRow,
      qty: 2,
      recipeSelections: poisonedSelections,
    };

    expect(canCarryReceptionRecipeSelections(customAwardLine)).toBe(false);
    expect(canCarryReceptionRecipeSelections(plainGoodsLine)).toBe(false);
    expect(sanitizeReceptionCartLine(customAwardLine).custom?.recipeSelections).toBeUndefined();
    expect(sanitizeReceptionCartLine(plainGoodsLine).recipeSelections).toBeUndefined();
    expect(
      updateRestoredReceptionCustomization(customAwardLine, {
        ...customAwardLine.custom!,
        recipeSelections: poisonedSelections,
      }).custom?.recipeSelections,
    ).toBeUndefined();

    // ١) بناء مسوّدة الاستقبال يسقط الكانسون من الأمر المخزني ومن البضاعة الجاهزة معاً
    const draft = buildDraftPayload({
      customer: {},
      effectiveTier: "RETAIL",
      channel: "WALK_IN",
      channelHandle: "",
      linkedConversationId: null,
      cart: [customAwardLine, plainGoodsLine],
    });
    const awardDraft = draft.lines[0]!;
    const goodsDraft = draft.lines[1]!;
    expect("customizationText" in awardDraft ? awardDraft.customizationText : null).toBe("نقش ليزر");
    expect("printSpec" in awardDraft ? JSON.parse(awardDraft.printSpec!).recipeSelections : undefined).toBeUndefined();
    expect("recipeSelections" in goodsDraft ? goodsDraft.recipeSelections : undefined).toBeUndefined();

    // ٢) استئناف مسوّدة قديمة ملوّثة في القاعدة لمنتج مخزني (CUSTOM + GOODS) يمسح recipeSelections
    const restored = prepareReceptionDraftCart(
      [
        {
          id: 910,
          lineKind: "CUSTOM",
          quantity: "1",
          unitPrice: "30000.00",
          variantId: 105,
          productUnitId: 305,
          title: "درع تكريم كريستال",
          printSpec: JSON.stringify({
            ...customAwardLine.custom,
            customBasePrice: 25000,
            recipeSelections: poisonedSelections,
          }),
          designImages: null,
        },
        {
          id: 911,
          lineKind: "GOODS",
          quantity: "2",
          unitPrice: "5000.00",
          variantId: 106,
          productUnitId: 306,
          title: "دفتر جامعي",
          printSpec: JSON.stringify({ recipeSelections: poisonedSelections }),
          designImages: null,
        },
      ],
      [awardRow, notebookRow],
    );
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.cart[0]?.custom?.recipeSelections).toBeUndefined();
      expect(restored.cart[1]?.recipeSelections).toBeUndefined();
    }

    // ٣) مصالحة السلة المحلّية من sessionStorage تمسح recipeSelections من الصنفين المخزنيين
    const reconciled = reconcileReceptionCartRows(
      [customAwardLine, plainGoodsLine],
      [awardRow, notebookRow],
    );
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.cart[0]?.custom?.recipeSelections).toBeUndefined();
      expect(reconciled.cart[1]?.recipeSelections).toBeUndefined();
    }
  });
});
