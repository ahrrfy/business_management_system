import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { TrpcContext } from "../../context";
import { receivePurchase } from "../../services/__tests__/helpers/legacyReceiveFixture";
import { purchaseRouter } from "../purchaseRouter";
import { purchaseReturnsRouter } from "../purchaseReturns";

function context(): TrpcContext {
  return {
    req: { headers: {} } as TrpcContext["req"],
    res: { cookie() {}, clearCookie() {} } as unknown as TrpcContext["res"],
    user: {
      id: 1,
      role: "admin",
      branchId: 1,
      name: "مالك الاختبار",
      email: "purchase-owner@test.local",
      isActive: true,
      isOwner: true,
    } as TrpcContext["user"],
  };
}

describe("ضوابط P0 للمشتريات على حد API", () => {
  it("لا يقبل إنشاء CONFIRMED ولا اعتماداً بلا سبب ومفتاح طلب", async () => {
    const caller = purchaseRouter.createCaller(context());
    const createInput = {
      supplierId: 1,
      branchId: 1,
      clientRequestId: "api-create-confirmed",
      items: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPrice: "1.00" }],
    };

    await expect(
      caller.createOrder({ ...createInput, status: "CONFIRMED" } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.confirmOrder({ purchaseOrderId: 1 } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("لا يعرّض الاستلام اليدوي ولا تسديد USD القديم عند API", () => {
    const routerSource = readFileSync("server/routers/purchaseRouter.ts", "utf8");
    expect(routerSource).not.toMatch(/^\s*receive\s*:/m);
    expect(routerSource).not.toContain("settleUsdDirect:");
  });

  it("يرفض CHECK في تسوية الشحن حتى عند استدعاء الخدمة مباشرة", async () => {
    await expect(
      receivePurchase(
        {
          purchaseOrderId: 999_991,
          lines: [{ purchaseOrderItemId: 999_992, receivedBaseQuantity: 1 }],
          shippingPaymentMethod: "CHECK",
          clientRequestId: "service-purchase-check-shipping",
        } as never,
        { userId: 1, branchId: 1, role: "admin" },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("لا يعرض مسار إنشاء مرتجع الشراء القديم على حد API", () => {
    const caller = purchaseReturnsRouter.createCaller(context());
    expect(caller).not.toHaveProperty("create");
  });
});
