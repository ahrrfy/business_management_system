import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { hasOverfilledPublicSensitiveBatch } from "../../middleware/publicSensitiveBatch";
import { storefrontRouter } from "../../routers/storefrontRouter";
import { router } from "../../trpc";
import { hashCouponCode } from "../couponService";
import {
  executeStorefrontAccountDeletionRequest,
  rejectStorefrontAccountDeletionRequest,
} from "../storefrontAccountDeletionService";
import * as turnstileService from "../storefrontTurnstile";
import { truncateAllTables } from "./__testUtils__";

const STAFF_SECRET = "staff_jwt_secret_for_testing_purposes_only_12345";

const ORIGINAL_JWT_SECRET = process.env.JWT_SECRET;
const ORIGINAL_TURNSTILE_ENABLED = process.env.STOREFRONT_TURNSTILE_ENABLED;
const ORIGINAL_ORDERING_ENABLED = process.env.STOREFRONT_ORDERING_ENABLED;
const ORIGINAL_TURNSTILE_SITE_KEY = process.env.STOREFRONT_TURNSTILE_SITE_KEY;
const ORIGINAL_TURNSTILE_SECRET_KEY = process.env.STOREFRONT_TURNSTILE_SECRET_KEY;
const ORIGINAL_TURNSTILE_HOSTNAMES = process.env.STOREFRONT_TURNSTILE_HOSTNAMES;

const mountedStorefrontRouter = router({ storefront: storefrontRouter });

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

function publicCaller(ip = "198.51.100.42") {
  return mountedStorefrontRouter.createCaller({
    req: {
      ip,
      headers: { "user-agent": "vitest-storefront-w2" },
      socket: { remoteAddress: ip },
    },
    res: {},
    user: null,
    sessionId: null,
  } as never).storefront;
}

describe("Storefront Account Deletion (Web Request + Admin Execution) & 1-Year Accounting Retention", () => {
  beforeEach(async () => {
    process.env.JWT_SECRET = STAFF_SECRET;
    delete process.env.STOREFRONT_TURNSTILE_ENABLED;
    await truncateAllTables();
    await db().insert(s.branches).values({
      id: 1,
      name: "الفرع الرئيسي",
      code: "MAIN",
      type: "MAIN",
    });
    await db().insert(s.users).values({
      id: 1,
      openId: "w2-admin",
      name: "مدير النظام",
      role: "admin",
      loginMethod: "local",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (ORIGINAL_JWT_SECRET === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = ORIGINAL_JWT_SECRET;
    if (ORIGINAL_TURNSTILE_ENABLED === undefined) delete process.env.STOREFRONT_TURNSTILE_ENABLED;
    else process.env.STOREFRONT_TURNSTILE_ENABLED = ORIGINAL_TURNSTILE_ENABLED;
    if (ORIGINAL_ORDERING_ENABLED === undefined) delete process.env.STOREFRONT_ORDERING_ENABLED;
    else process.env.STOREFRONT_ORDERING_ENABLED = ORIGINAL_ORDERING_ENABLED;
    if (ORIGINAL_TURNSTILE_SITE_KEY === undefined) delete process.env.STOREFRONT_TURNSTILE_SITE_KEY;
    else process.env.STOREFRONT_TURNSTILE_SITE_KEY = ORIGINAL_TURNSTILE_SITE_KEY;
    if (ORIGINAL_TURNSTILE_SECRET_KEY === undefined) delete process.env.STOREFRONT_TURNSTILE_SECRET_KEY;
    else process.env.STOREFRONT_TURNSTILE_SECRET_KEY = ORIGINAL_TURNSTILE_SECRET_KEY;
    if (ORIGINAL_TURNSTILE_HOSTNAMES === undefined) delete process.env.STOREFRONT_TURNSTILE_HOSTNAMES;
    else process.env.STOREFRONT_TURNSTILE_HOSTNAMES = ORIGINAL_TURNSTILE_HOSTNAMES;
  });

  it("blocks HTTP batching for requestAccountDeletion and uploadCustomizationAsset", () => {
    expect(
      hasOverfilledPublicSensitiveBatch(
        "/storefront.requestAccountDeletion,storefront.requestAccountDeletion",
      ),
    ).toBe(true);
    expect(
      hasOverfilledPublicSensitiveBatch(
        "/storefront.uploadCustomizationAsset,storefront.uploadCustomizationAsset",
      ),
    ).toBe(true);
    expect(hasOverfilledPublicSensitiveBatch("/storefront.requestAccountDeletion")).toBe(false);
    expect(hasOverfilledPublicSensitiveBatch("/storefront.uploadCustomizationAsset")).toBe(false);
  });

  it("persists web requestAccountDeletion without phone enumeration, hashes canonical phone, and enforces Turnstile when enabled", async () => {
    const caller = publicCaller("203.0.113.77");

    await db().insert(s.customers).values({
      id: 501,
      name: "عميل مسجل",
      phone: "+9647708889900",
      customerType: "فرد",
      defaultPriceTier: "RETAIL",
      creditLimit: "0",
      currentBalance: "0",
      isActive: true,
    });

    const knownRes = await caller.requestAccountDeletion({
      phone: "0770 888 9900",
      reason: "أرغب بحذف بياناتي الشخصية",
    });
    const unknownRes = await caller.requestAccountDeletion({
      phone: "07801239876",
      reason: "رقم غير مسجل مسبقاً",
    });

    expect(Object.keys(knownRes).sort()).toEqual(["ok", "requestNumber", "retentionDays"]);
    expect(Object.keys(unknownRes).sort()).toEqual(["ok", "requestNumber", "retentionDays"]);
    expect(knownRes).toMatchObject({
      ok: true,
      requestNumber: expect.stringMatching(/^ADR-/),
      retentionDays: 365,
    });
    expect(unknownRes).toMatchObject({
      ok: true,
      requestNumber: expect.stringMatching(/^ADR-/),
      retentionDays: 365,
    });
    expect(knownRes.requestNumber).not.toBe(unknownRes.requestNumber);

    const expectedKnownHash = createHash("sha256")
      .update("+9647708889900", "utf8")
      .digest("hex");
    const rows = await db().select().from(s.storefrontAccountDeletionRequests);
    expect(rows).toHaveLength(2);
    const knownRow = rows.find((r) => r.requestNumber === knownRes.requestNumber)!;
    const unknownRow = rows.find((r) => r.requestNumber === unknownRes.requestNumber)!;
    expect(knownRow.phoneHash).toBe(expectedKnownHash);
    expect(knownRow.customerId).toBe(501);
    expect(knownRow.status).toBe("PENDING_REVIEW");
    expect(unknownRow.customerId).toBeNull();
    expect(unknownRow.requestedIpHash).toMatch(/^[0-9a-f]{64}$/);

    const [stillActive] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 501));
    expect(stillActive.isActive).toBe(true);
    expect(stillActive.phone).toBe("+9647708889900");

    await expect(
      caller.requestAccountDeletion({ phone: "12345" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    process.env.STOREFRONT_TURNSTILE_ENABLED = "1";
    const turnstileSpy = vi
      .spyOn(turnstileService, "verifyStorefrontTurnstile")
      .mockResolvedValue(undefined);

    await expect(
      caller.requestAccountDeletion({ phone: "07708889900" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(turnstileSpy).not.toHaveBeenCalled();

    await expect(
      caller.requestAccountDeletion({
        phone: "07708889900",
        turnstileToken: "valid-turnstile-token",
      }),
    ).resolves.toMatchObject({ ok: true, retentionDays: 365 });
    expect(turnstileSpy).toHaveBeenCalled();
    turnstileSpy.mockRestore();
  });

  it("executes and rejects web account deletion requests while guarding active orders/balances and preserving 1-year accounting records", async () => {
    const caller = publicCaller("203.0.113.88");
    await db().insert(s.customers).values({
      id: 601,
      name: "علي الربيعي",
      phone: "+9647712223344",
      address: "بغداد - الكرادة",
      customerType: "فرد",
      defaultPriceTier: "RETAIL",
      creditLimit: "0",
      currentBalance: "5000.00",
      isActive: true,
    });
    await db().insert(s.loyaltyPrograms).values({
      id: 1,
      name: "برنامج الولاء",
      status: "ACTIVE",
      pointsPerIqd: "0.01",
      iqdDiscountPerPoint: "50",
    });
    await db().insert(s.loyaltyAccounts).values({
      id: 1,
      programId: 1,
      customerId: 601,
      pointsBalance: "120.00",
    });
    await db().insert(s.promotions).values({
      id: 1,
      name: "خصم",
      type: "AMOUNT",
      discountAmount: "2000.00",
      discountPercent: "0.00",
      scope: "ALL",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
      minLineAmount: "0.00",
      isActive: true,
      applicationMode: "COUPON",
    });
    await db().insert(s.couponPrograms).values({
      id: 1,
      promotionId: 1,
      name: "برنامج قسائم",
      status: "ACTIVE",
      validFrom: new Date("2026-01-01T00:00:00Z"),
      perCouponLimit: 1,
      perCustomerLimit: 1,
      codePrefix: "VIP",
      createdBy: 1,
    });
    await db().insert(s.coupons).values({
      id: 1,
      programId: 1,
      code: "VIP-601",
      codeHash: hashCouponCode("VIP-601"),
      customerId: 601,
      status: "ACTIVE",
    });

    const reqRes = await caller.requestAccountDeletion({
      phone: "07712223344",
      reason: "طلب حذف عبر الموقع",
    });
    const [reqRow] = await db()
      .select()
      .from(s.storefrontAccountDeletionRequests)
      .where(eq(s.storefrontAccountDeletionRequests.requestNumber, reqRes.requestNumber));

    // Guard 1: Non-zero AR balance blocks execution
    await expect(
      executeStorefrontAccountDeletionRequest({ requestId: reqRow.id, actorUserId: 1 }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await db().update(s.customers).set({ currentBalance: "0.00" }).where(eq(s.customers.id, 601));

    // Guard 2: In-flight PENDING order blocks execution
    await db().insert(s.onlineOrders).values({
      id: 700,
      orderNumber: "ORD-700",
      customerId: 601,
      branchId: 1,
      subtotal: "10000.00",
      shippingCost: "5000.00",
      total: "15000.00",
      status: "PENDING",
      shippingAddress: "بغداد",
      governorate: "baghdad",
    });
    await expect(
      executeStorefrontAccountDeletionRequest({ requestId: reqRow.id, actorUserId: 1 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await db().update(s.onlineOrders).set({ status: "DELIVERED" }).where(eq(s.onlineOrders.id, 700));

    const executed = await executeStorefrontAccountDeletionRequest({
      requestId: reqRow.id,
      actorUserId: 1,
    });
    expect(executed.anonymizedCustomerId).toBe(601);

    const [afterCust] = await db().select().from(s.customers).where(eq(s.customers.id, 601));
    expect(afterCust.isActive).toBe(false);
    expect(afterCust.phone).toBeNull();
    expect(afterCust.address).toBeNull();
    expect(afterCust.retentionUntil).not.toBeNull();

    const [afterCoupon] = await db().select().from(s.coupons).where(eq(s.coupons.id, 1));
    expect(afterCoupon.status).toBe("VOID");

    const [afterLoyalty] = await db()
      .select()
      .from(s.loyaltyAccounts)
      .where(eq(s.loyaltyAccounts.customerId, 601));
    expect(afterLoyalty.pointsBalance).toBe("0.00");

    // Reject path on a second request
    const req2 = await caller.requestAccountDeletion({ phone: "07809998877" });
    const [req2Row] = await db()
      .select()
      .from(s.storefrontAccountDeletionRequests)
      .where(eq(s.storefrontAccountDeletionRequests.requestNumber, req2.requestNumber));
    const rejected = await rejectStorefrontAccountDeletionRequest({
      requestId: req2Row.id,
      rejectionNote: "لم يتم التحقق من الهوية",
      actorUserId: 1,
    });
    expect(rejected.ok).toBe(true);
  });

  it("allows requestAccountDeletion with real Turnstile verification even when STOREFRONT_ORDERING_ENABLED=0", async () => {
    process.env.STOREFRONT_TURNSTILE_ENABLED = "1";
    process.env.STOREFRONT_ORDERING_ENABLED = "0";
    process.env.STOREFRONT_TURNSTILE_SITE_KEY = "0x4AAAAAA_test_site";
    process.env.STOREFRONT_TURNSTILE_SECRET_KEY = "0x4AAAAAA_test_secret";
    process.env.STOREFRONT_TURNSTILE_HOSTNAMES = "store.alarabiya.iq";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          action: "storefront_order_verify",
          hostname: "store.alarabiya.iq",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const caller = publicCaller("203.0.113.99");
    await expect(
      caller.requestAccountDeletion({
        phone: "07708889900",
        reason: "طلب حذف قانوني أثناء إيقاف الطلبات مؤقتاً",
        turnstileToken: "real-cf-turnstile-token",
      }),
    ).resolves.toMatchObject({
      ok: true,
      requestNumber: expect.stringMatching(/^ADR-/),
      retentionDays: 365,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
