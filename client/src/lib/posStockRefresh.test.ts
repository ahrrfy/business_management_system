import { describe, expect, it } from "vitest";
import { markPosTabsStockStale, reconcilePosTabsStock } from "./posStockRefresh";

describe("تحديث مخزون سلال الكاشير", () => {
  it("يعتبر مخزون المسودة مجهولاً حتى تصل أول لقطة حيّة", () => {
    const tabs = [{ id: 1, cart: [{ row: { branchId: 1, productUnitId: 3, stockBase: 90, reservedBase: 5, availableBase: 85, isService: false }, qty: 1 }] }];
    const [stale] = markPosTabsStockStale(tabs);

    expect(stale.cart[0].row).toMatchObject({ stockBase: 90 });
    expect(stale.cart[0].row.branchId).toBeUndefined();
    expect(stale.cart[0].row.availableBase).toBeUndefined();
    expect(tabs[0].cart[0].row.availableBase).toBe(85);
  });

  it("يستبدل لقطة المسودة القديمة في كل التبويبات ولقطة ما قبل الكوبون", () => {
    const staleRow = { branchId: 1, productUnitId: 7, stockBase: 0, reservedBase: 0, availableBase: 0, openedAt: null, isService: false };
    const tabs = [
      { id: 1, cart: [{ row: staleRow, preCouponRow: staleRow, qty: 1 }] },
      { id: 2, cart: [{ row: { ...staleRow, stockBase: 4 }, qty: 2 }] },
    ];

    const refreshed = reconcilePosTabsStock(
      tabs,
      [{ branchId: 1, productUnitId: 7, stockBase: 80, reservedBase: 0, availableBase: 80, openedAt: "2026-08-15", isService: false }],
      1,
    );

    expect(refreshed[0].cart[0].row.stockBase).toBe(80);
    expect(refreshed[0].cart[0].preCouponRow?.stockBase).toBe(80);
    expect(refreshed[1].cart[0].row.stockBase).toBe(80);
    expect(tabs[0].cart[0].row.stockBase).toBe(0);
  });

  it("يربط الرصيد بالفرع الفعلي ويصفّر وحدة حُذفت بدلاً من إبقاء رقم كاذب", () => {
    const tabs = [{ id: 1, cart: [{ row: { branchId: 1, productUnitId: 9, stockBase: 25, isService: false }, qty: 1 }] }];
    const refreshed = reconcilePosTabsStock(tabs, [], 2);

    expect(refreshed[0].cart[0].row).toMatchObject({
      branchId: 2,
      stockBase: 0,
      reservedBase: 0,
      availableBase: 0,
    });
  });

  it("تجعل اللقطة الأحدث هي الظاهرة بلا تعديل المدخل عند تحديثين متعاقبين", () => {
    const tabs = [{ id: 1, cart: [{ row: { branchId: 1, productUnitId: 5, stockBase: 10, isService: false }, qty: 1 }] }];
    const first = reconcilePosTabsStock(
      tabs,
      [{ branchId: 1, productUnitId: 5, stockBase: 9, reservedBase: 2, availableBase: 7, openedAt: null, isService: false }],
      1,
    );
    const latest = reconcilePosTabsStock(
      first,
      [{ branchId: 1, productUnitId: 5, stockBase: -1, reservedBase: 0, availableBase: 0, openedAt: null, isService: false }],
      1,
    );

    expect(latest[0].cart[0].row).toMatchObject({ stockBase: -1, reservedBase: 0, availableBase: 0 });
    expect(first[0].cart[0].row).toMatchObject({ stockBase: 9, reservedBase: 2, availableBase: 7 });
  });

  it("يحدّث اسم المنتج في السلال المفتوحة عند وصول لقطة خادمية باسم جديد", () => {
    const tabs = [
      {
        id: 1,
        cart: [
          {
            row: {
              branchId: 1,
              productUnitId: 10,
              productName: "اسم قديم غير محدّث",
              stockBase: 4,
              isService: false,
            },
            qty: 1,
          },
        ],
      },
    ];

    const refreshed = reconcilePosTabsStock(
      tabs,
      [
        {
          branchId: 1,
          productUnitId: 10,
          productName: "اسم المنتج المصحح من الخادم",
          stockBase: 4,
          reservedBase: 0,
          availableBase: 4,
          openedAt: null,
          isService: false,
          allowBackorder: false,
        },
      ],
      1,
    );

    expect(refreshed[0].cart[0].row.productName).toBe("اسم المنتج المصحح من الخادم");
  });

  it("يطهّر اختيارات وصفات الخدمة المتقادمة من سطر تجزئة حسمت اللقطة الحيّة أنه صنف مخزني غير خدمي ويصونها للخدمة", () => {
    const selections = [{ recipeLineId: 9913, variantId: 1627, label: "أسود" }];
    const tabs = [
      {
        id: 1,
        cart: [
          {
            row: { branchId: 1, productUnitId: 11, stockBase: 10, isService: true },
            qty: 1,
            recipeSelections: selections,
          },
          {
            row: { branchId: 1, productUnitId: 12, stockBase: 0, isService: true },
            qty: 1,
            recipeSelections: selections,
          },
        ],
      },
    ];

    const refreshed = reconcilePosTabsStock(
      tabs,
      [
        {
          branchId: 1,
          productUnitId: 11,
          stockBase: 10,
          reservedBase: 0,
          availableBase: 10,
          openedAt: null,
          isService: false,
          allowBackorder: false,
        },
        {
          branchId: 1,
          productUnitId: 12,
          stockBase: 0,
          reservedBase: 0,
          availableBase: 0,
          openedAt: null,
          isService: true,
          allowBackorder: true,
        },
      ],
      1,
    );

    expect(refreshed[0].cart[0].row.isService).toBe(false);
    expect(refreshed[0].cart[0].recipeSelections).toBeUndefined();
    expect(refreshed[0].cart[1].row.isService).toBe(true);
    expect(refreshed[0].cart[1].recipeSelections).toEqual(selections);
  });
});

