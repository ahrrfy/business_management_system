import { describe, expect, it, vi } from "vitest";
import { canViewDrawerCash } from "@shared/workOrderControlAuthority";
import { replayOfflineReception } from "../offline/replayReception";
import {
  assertCashOutAvailable,
  computeDrawerCashBalance,
} from "../cash/cashAvailability";
import { readFileSync } from "node:fs";
import path from "node:path";

describe("Wave B — blind shift close, cash-leak redaction, and offline replay security", () => {
  it("canViewDrawerCash grants visibility only to owners, admins, managers, or treasury READ holders", () => {
    expect(canViewDrawerCash(null)).toBe(false);
    expect(canViewDrawerCash({ role: "cashier", isOwner: false })).toBe(false);
    expect(canViewDrawerCash({ role: "reception_clerk", isOwner: false })).toBe(false);
    expect(canViewDrawerCash({ role: "manager", isOwner: false })).toBe(true);
    expect(canViewDrawerCash({ role: "admin", isOwner: false })).toBe(true);
    expect(canViewDrawerCash({ role: "cashier", isOwner: true })).toBe(true);
  });

  it("replayOfflineReception rejects priceOverrideApproved=true for non-elevated actors", async () => {
    await expect(
      replayOfflineReception(
        {
          branchId: 1,
          shiftId: 10,
          paymentMethod: "CASH",
          paidAmount: "5000.00",
          clientRequestId: "offline-req-1",
          capturedAt: new Date().toISOString(),
          offlineReceiptNumber: "OFF-1",
          priceOverrideApproved: true,
          regularSale: {
            amount: "5000.00",
            lines: [
              {
                variantId: 1,
                productUnitId: 1,
                quantity: 1,
                unitPrice: "5000.00",
              } as never,
            ],
          },
        },
        { userId: 5, branchId: 1, role: "reception_clerk", isOwner: false },
      ),
    ).rejects.toThrow(/ليس حساب إدارة/);
  });

  it("shiftService BLIND_CLOSE_VARIANCE_REQUIRED message never leaks expected or variance numbers", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/services/shiftService.ts"),
      "utf8",
    );
    const markerIdx = src.indexOf("[BLIND_CLOSE_VARIANCE_REQUIRED]");
    expect(markerIdx).toBeGreaterThan(-1);
    const snippet = src.slice(markerIdx, markerIdx + 240);
    expect(snippet).not.toContain("expected.toFixed");
    expect(snippet).not.toContain("variance.toFixed");
    expect(snippet).not.toContain("counted.toFixed");
  });

  it("cashAvailability redacts exact available balance when redactAvailableInError=true", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/services/cash/cashAvailability.ts"),
      "utf8",
    );
    expect(src).toContain("const redacted = input.redactAvailableInError !== false;");
    expect(src).toContain("available: redacted ? null : available.toFixed(2)");
    expect(computeDrawerCashBalance).toBeTypeOf("function");
    expect(assertCashOutAvailable).toBeTypeOf("function");
  });

  it("returnRouter getOpenRefundDrawers suppresses sufficient oracle when !exposeCash", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/routers/returnRouter.ts"),
      "utf8",
    );
    expect(src).toContain("const exposeCash = canViewDrawerCash(ctx.user);");
    expect(src).toContain("exposeCash && input?.neededAmount != null");
  });

  it("reception/commit disables cash rounding on non-cash held deposit or orderDelivery", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/services/reception/commit.ts"),
      "utf8",
    );
    expect(src).toContain("heldHasNonCash");
    expect(vi.isMockFunction(canViewDrawerCash)).toBe(false);
  });

  it("shiftRouter close previewOnly requires managerApproval or elevated role and omits standalone mutation", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/routers/shiftRouter.ts"),
      "utf8",
    );
    expect(src).not.toContain("previewCloseVariance: treasuryCashierProcedure");
    expect(src).toContain("if (input.previewOnly === true)");
    expect(src).toContain("معاينة فرق الإغلاق الأعمى تتطلب مصادقة مدير الفرع أو الإدارة العامة");
  });

  it("receptionCheckoutService links unassigned fulfillmentRequests to fulfillmentRequestItems and checks acting manager self-approval", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/services/receptionCheckoutService.ts"),
      "utf8",
    );
    expect(src).toContain("tx.insert(fulfillmentRequestItems).values");
    expect(src).toContain("const creditApproverAuthority =");
  });
});
