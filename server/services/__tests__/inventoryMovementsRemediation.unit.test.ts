import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tx } from "../../db";

const availabilityMock = vi.fn();
const openingWindowMock = vi.fn();

vi.mock("../catalog/variantAvailability", () => ({
  loadVariantAvailability: (...args: unknown[]) => availabilityMock(...args),
}));

vi.mock("../openingModeService", () => ({
  readOpeningWindowState: (...args: unknown[]) => openingWindowMock(...args),
}));

import { assertWorkOrderMaterialAvailabilityTx } from "../workOrder/create";
import {
  movementEquationParts,
  movementSourceText,
} from "@/components/inventory/MovementSource";

function mockStockTx(
  stockRows: Array<{
    variantId: number;
    quantity: number;
    openedAt: Date | null;
  }>,
): { tx: Tx; insertCalls: number; selectCalls: number } {
  let insertCalls = 0;
  let selectCalls = 0;
  const tx = {
    insert: () => ({
      values: () => ({
        onDuplicateKeyUpdate: async () => {
          insertCalls += 1;
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            for: async () => {
              selectCalls += 1;
              return stockRows;
            },
          }),
        }),
      }),
    }),
  } as unknown as Tx;
  return {
    tx,
    get insertCalls() {
      return insertCalls;
    },
    get selectCalls() {
      return selectCalls;
    },
  };
}

describe("inventory movements & work-order availability remediation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openingWindowMock.mockResolvedValue({ active: false, maxQty: 100 });
  });

  it("formats opening stocktake reconciliation equation clearly when post-count movements occurred (KH-927 case)", () => {
    const source = {
      sessionId: 6,
      code: "CNT-2026-0006-XK9N",
      sessionType: "OPENING" as const,
      approvedByName: "شهد خالد نجم",
      decidedByName: null,
      countedByName: "هبه محمد النعيمي",
      countedQty: 5,
      countedAt: new Date("2026-08-06T15:59:38.000Z"),
      finalQty: 2,
      diffQty: 5,
      netAfterCount: -3,
      bookBeforeAdjust: -3,
      autoApplied: true,
    };

    const parts = movementEquationParts(source);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toContain("العد الفعلي: 5");
    expect(parts[1]).toBe("حركات بين العد والاعتماد: −3");
    expect(parts[2]).toBe("التسوية الدفترية: من -3 إلى 2");

    const fullText = movementSourceText(source);
    expect(fullText).toContain("رصيد آلي من اعتماد الجرد الافتتاحي CNT-2026-0006-XK9N");
    expect(fullText).toContain("حركات بين العد والاعتماد: −3");
    expect(fullText).toContain("التسوية الدفترية: من -3 إلى 2");
  });

  it("omits post-count movement clause when netAfterCount is zero and degrades cleanly when legacy fields are null", () => {
    const cleanMatch = {
      sessionId: 10,
      code: "CNT-2026-0010-ABCD",
      sessionType: "NORMAL" as const,
      approvedByName: "أحمد",
      decidedByName: "سارة",
      countedByName: "علي",
      countedQty: 8,
      countedAt: new Date("2026-09-01T10:00:00.000Z"),
      finalQty: 8,
      diffQty: 2,
      netAfterCount: 0,
      bookBeforeAdjust: 6,
      autoApplied: false,
    };
    const parts = movementEquationParts(cleanMatch);
    expect(parts).toHaveLength(2);
    expect(parts.some((p) => p.includes("حركات بين العد والاعتماد"))).toBe(false);
    expect(parts[1]).toBe("التسوية الدفترية: من 6 إلى 8");

    const legacyNulls = {
      ...cleanMatch,
      countedQty: null,
      countedAt: null,
      finalQty: null,
      diffQty: null,
      netAfterCount: null,
      bookBeforeAdjust: null,
    };
    expect(movementEquationParts(legacyNulls)).toEqual([]);
  });

  it("short-circuits without touching DB when work order has zero physical material requirements", async () => {
    const mocked = mockStockTx([]);
    await assertWorkOrderMaterialAvailabilityTx(
      mocked.tx,
      1,
      [],
      new Map(),
    );
    expect(availabilityMock).not.toHaveBeenCalled();
    expect(mocked.insertCalls).toBe(0);
    expect(mocked.selectCalls).toBe(0);
  });

  it("rejects creating a work order when stock is zero and opening mode is inactive", async () => {
    const mocked = mockStockTx([
      { variantId: 2724, quantity: 0, openedAt: new Date("2026-08-11T18:43:01Z") },
    ]);
    availabilityMock.mockResolvedValue(
      new Map([[2724, { onHandBase: 0, formalReservationBase: 0, reservedBase: 0, availableBase: 0 }]]),
    );

    await expect(
      assertWorkOrderMaterialAvailabilityTx(
        mocked.tx,
        1,
        [{ variantId: 2724, baseQuantity: 1 }],
        new Map([[2724, { id: 2724, name: "مفكرة مع نوت وكوب KH-927", costPrice: "19500.00" }]]),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/المخزون غير كافٍ/),
    });
    expect(availabilityMock).toHaveBeenCalledWith(mocked.tx, 1, [2724], {
      lock: true,
      excludeWorkOrderId: undefined,
    });
  });

  it("rejects creating a work order when remaining on-hand units are already allocated to another RECEIVED work order", async () => {
    const mocked = mockStockTx([
      { variantId: 2724, quantity: 2, openedAt: new Date("2026-08-11T18:43:01Z") },
    ]);
    availabilityMock.mockResolvedValue(
      new Map([[2724, { onHandBase: 2, formalReservationBase: 0, reservedBase: 2, availableBase: 0 }]]),
    );

    await expect(
      assertWorkOrderMaterialAvailabilityTx(
        mocked.tx,
        1,
        [{ variantId: 2724, baseQuantity: 1 }],
        new Map([[2724, { id: 2724, name: "مفكرة مع نوت وكوب KH-927", costPrice: "19500.00" }]]),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/محجوز لطلب آخر/),
    });
  });

  it("permits unopened valued material during active Opening Mode within floor and blocks once openedAt is stamped", async () => {
    openingWindowMock.mockResolvedValue({ active: true, maxQty: 5 });

    const unopenedTx = mockStockTx([
      { variantId: 2724, quantity: 0, openedAt: null },
    ]);
    availabilityMock.mockResolvedValue(
      new Map([[2724, { onHandBase: 0, formalReservationBase: 0, reservedBase: 0, availableBase: 0 }]]),
    );
    await expect(
      assertWorkOrderMaterialAvailabilityTx(
        unopenedTx.tx,
        1,
        [{ variantId: 2724, baseQuantity: 2 }],
        new Map([[2724, { id: 2724, name: "مفكرة مع نوت وكوب KH-927", costPrice: "19500.00" }]]),
      ),
    ).resolves.toBeUndefined();

    const openedTx = mockStockTx([
      { variantId: 2724, quantity: 0, openedAt: new Date("2026-08-11T18:43:01Z") },
    ]);
    await expect(
      assertWorkOrderMaterialAvailabilityTx(
        openedTx.tx,
        1,
        [{ variantId: 2724, baseQuantity: 1 }],
        new Map([[2724, { id: 2724, name: "مفكرة مع نوت وكوب KH-927", costPrice: "19500.00" }]]),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/مفتتحة \(مجرودة\)/),
    });
  });
});
