export interface LivePosStockRow {
  branchId: number;
  productUnitId: number;
  stockBase: number;
  reservedBase: number;
  availableBase: number;
  openedAt: Date | string | null;
  isService: boolean;
  /** «يُباع بالطلب» (0318): يتجدّد مع اللقطة الحيّة — وسمُ منتجٍ قد يتغيّر بين تبويبٍ وآخر. */
  allowBackorder: boolean;
  productName?: string;
}

type StockAwareRow = {
  branchId?: number;
  productUnitId: number;
  stockBase: number;
  reservedBase?: number;
  availableBase?: number;
  openedAt?: Date | string | null;
  isService: boolean;
  allowBackorder?: boolean;
  productName?: string;
};

type StockAwareCartItem<R extends StockAwareRow> = {
  row: R;
  preCouponRow?: R;
  recipeSelections?: unknown;
};

/** المسودة تحفظ تفاصيل البيع لا حقيقة المخزون؛ تُوسَم مجهولة حتى تصل أول لقطة حيّة. */
export function markPosTabsStockStale<
  R extends StockAwareRow,
  I extends StockAwareCartItem<R>,
  T extends { cart: I[] },
>(tabs: T[]): T[] {
  const markRow = (row: R): R => ({
    ...row,
    branchId: undefined,
    reservedBase: undefined,
    availableBase: undefined,
  });
  return tabs.map((tab) => ({
    ...tab,
    cart: tab.cart.map((item) => ({
      ...item,
      row: markRow(item.row),
      ...(item.preCouponRow ? { preCouponRow: markRow(item.preCouponRow) } : {}),
    })),
  })) as T[];
}

/** يحدّث كل تبويبات الكاشير، بما فيها لقطة ما قبل الكوبون، من قراءة مخزون خادمية واحدة. */
export function reconcilePosTabsStock<
  R extends StockAwareRow,
  I extends StockAwareCartItem<R>,
  T extends { cart: I[] },
>(tabs: T[], snapshotRows: LivePosStockRow[], effectiveBranchId: number): T[] {
  const byUnitId = new Map(snapshotRows.map((row) => [row.productUnitId, row]));

  const refreshRow = (row: R): R => {
    const snapshot = byUnitId.get(row.productUnitId);
    if (!snapshot) {
      return {
        ...row,
        branchId: effectiveBranchId,
        stockBase: 0,
        reservedBase: 0,
        availableBase: 0,
      };
    }
    return {
      ...row,
      ...(snapshot.productName ? { productName: snapshot.productName } : {}),
      branchId: snapshot.branchId,
      stockBase: snapshot.stockBase,
      reservedBase: snapshot.reservedBase,
      availableBase: snapshot.availableBase,
      openedAt: snapshot.openedAt,
      isService: snapshot.isService,
      allowBackorder: snapshot.allowBackorder,
    };
  };

  return tabs.map((tab) => ({
    ...tab,
    cart: tab.cart.map((item) => {
      const nextRow = refreshRow(item.row);
      const nextPreCoupon = item.preCouponRow ? refreshRow(item.preCouponRow) : undefined;
      if (!nextRow.isService && item.recipeSelections !== undefined) {
        const { recipeSelections: _dropSelections, ...restItem } = item;
        return {
          ...restItem,
          row: nextRow,
          ...(nextPreCoupon ? { preCouponRow: nextPreCoupon } : {}),
        } as I;
      }
      return {
        ...item,
        row: nextRow,
        ...(nextPreCoupon ? { preCouponRow: nextPreCoupon } : {}),
      };
    }),
  })) as T[];
}
