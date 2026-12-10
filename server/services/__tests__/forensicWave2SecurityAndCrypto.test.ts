import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { decodeProtectedHeader, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({
  getDb: () => null,
  getPool: () => {
    throw new Error("DB connection forbidden in pure unit test");
  },
}));
vi.mock("../tx", () => ({
  withTx: async (fn: (tx: any) => Promise<unknown>) =>
    fn({
      insert: () => ({ values: async () => undefined }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    }),
  requireDb: () => {
    throw new Error("DB connection forbidden in pure unit test");
  },
}));

import {
  deriveDomainJwtKey,
  jwtDomainKid,
  type JwtKeyDomain,
} from "../../auth/jwtKeys";
import { RealtimeBridgeManager } from "../../realtime/bridge";
import {
  maskCustomerPhone,
  MASKED_COST_PLACEHOLDER,
  maskPurchaseCost,
  maskSecretToken,
  maskSupplierPhone,
  REDACTED_SECRET_PLACEHOLDER,
} from "../../../shared/sensitiveDataMasking";
import { signCountToken, verifyCountToken } from "../countPortal/token";
import {
  __resetKeyCacheForTests,
  decryptSecret,
  encryptSecret,
} from "../cryptoService";
import {
  issueRestoreUploadTicket,
  verifyRestoreUploadTicket,
} from "../maintenanceService";
import {
  computeOrderDeliveryOtp,
  verifyOrderDeliveryOtp,
} from "../onlineOrderService";
import {
  __resetCustomizationUploadQuotaForTests,
  assertCustomizationUploadIpQuota,
  CUSTOMIZATION_ORPHAN_QUOTA_WINDOW_MS,
  ORPHAN_ASSET_TTL_MS,
} from "../storefrontCustomizationAssetService";
import {
  signStorefrontCustomerSession,
  verifyStorefrontCustomerSession,
} from "../storefrontCustomerIdentityService";
import {
  fetchInboundMedia,
  guardMediaUrl,
  shouldSendMediaBearerAuth,
} from "../whatsapp/mediaService";

const TEST_JWT_SECRET = `unit-jwt-fixture-${"m".repeat(24)}`;
const TEST_ENC_KEY_HEX = Buffer.alloc(32, 0x2a).toString("hex");

beforeEach(() => {
  vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
  vi.stubEnv("INTEGRATIONS_ENCRYPTION_KEY", TEST_ENC_KEY_HEX);
  delete process.env.JWT_DISABLE_RAW_FALLBACK;
  delete process.env.STOREFRONT_JWT_SECRET;
  delete process.env.DELIVERY_OTP_SECRET;
  delete process.env.INTEGRATIONS_ENCRYPTION_KEYRING;
  __resetKeyCacheForTests();
  __resetCustomizationUploadQuotaForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetKeyCacheForTests();
  __resetCustomizationUploadQuotaForTests();
});

describe("S-05: HKDF-SHA256 JWT/HMAC domain separation across all 5 subsystems", () => {
  it("derives cryptographically distinct keys across all domains", () => {
    const domains: JwtKeyDomain[] = [
      "session",
      "2fa-ticket",
      "kiosk-session",
      "native-device-challenge",
      "maintenance_restore",
      "storefront_customer",
      "count_portal",
      "online_order",
      "realtime_bridge",
    ];
    const hexKeys = domains.map((d) =>
      Buffer.from(deriveDomainJwtKey(TEST_JWT_SECRET, d)).toString("hex"),
    );
    expect(new Set(hexKeys).size).toBe(domains.length);
  });

  it("isolates maintenance_restore tickets from cross-domain forgery while keeping legacy raw fallback", async () => {
    const ticket = await issueRestoreUploadTicket({
      userId: 1,
      sessionId: 101,
      dbName: "erp",
      fileName: "backup_2026.sql",
      fileSize: 4096,
    });
    expect(decodeProtectedHeader(ticket).kid).toBe(jwtDomainKid("maintenance_restore"));
    const verified = await verifyRestoreUploadTicket(ticket);
    expect(verified).toMatchObject({
      userId: 1,
      sessionId: 101,
      dbName: "erp",
      fileName: "backup_2026.sql",
      fileSize: 4096,
    });

    // Cross-domain forgery signed with count_portal HKDF key (even with stripped kid) MUST fail
    const forgedNoKid = await new SignJWT({
      purpose: "restore-upload",
      uid: 1,
      sid: 101,
      db: "erp",
      name: "backup_2026.sql",
      size: 4096,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("business-management-system")
      .setAudience("restore-upload")
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(deriveDomainJwtKey(TEST_JWT_SECRET, "count_portal"));
    expect(await verifyRestoreUploadTicket(forgedNoKid)).toBeNull();

    // Legacy raw-secret token (no kid) verifies until JWT_DISABLE_RAW_FALLBACK is enabled
    const legacyRaw = await new SignJWT({
      purpose: "restore-upload",
      uid: 2,
      sid: 202,
      db: "erp",
      name: "legacy_dump.sql",
      size: 8192,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("business-management-system")
      .setAudience("restore-upload")
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    expect(await verifyRestoreUploadTicket(legacyRaw)).toMatchObject({ userId: 2, sessionId: 202 });

    vi.stubEnv("JWT_DISABLE_RAW_FALLBACK", "true");
    expect(await verifyRestoreUploadTicket(legacyRaw)).toBeNull();
    expect(await verifyRestoreUploadTicket(ticket)).toMatchObject({ userId: 1 });
  });

  it("isolates storefront_customer sessions from other HKDF domains and supports raw fallback", async () => {
    const token = await signStorefrontCustomerSession({
      customerId: 55,
      firebaseUid: "fuid-55",
      phone: "+9647701234567",
      sessionVersion: 0,
    });
    expect(decodeProtectedHeader(token).kid).toBe(jwtDomainKid("storefront_customer"));
    await expect(verifyStorefrontCustomerSession(token)).resolves.toEqual({
      customerId: 55,
      firebaseUid: "fuid-55",
      phone: "+9647701234567",
    });

    // Forged customer token signed with count_portal domain key MUST be rejected
    const forgedFromCountPortal = await new SignJWT({
      scope: "storefront-customer",
      cid: 55,
      fuid: "fuid-55",
      phone: "+9647701234567",
      sv: 0,
    })
      .setProtectedHeader({
        alg: "HS256",
        typ: "JWT",
        kid: jwtDomainKid("count_portal"),
      })
      .setIssuer("alarabiya-storefront")
      .setAudience("customer-mobile")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(deriveDomainJwtKey(TEST_JWT_SECRET, "count_portal"));
    await expect(verifyStorefrontCustomerSession(forgedFromCountPortal)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    // Legacy raw token works before disabling fallback, then fails when disabled
    const legacyCustomerRaw = await new SignJWT({
      scope: "storefront-customer",
      cid: 88,
      fuid: "fuid-88",
      phone: "+9647801112233",
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("alarabiya-storefront")
      .setAudience("customer-mobile")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    await expect(verifyStorefrontCustomerSession(legacyCustomerRaw)).resolves.toMatchObject({
      customerId: 88,
    });

    vi.stubEnv("JWT_DISABLE_RAW_FALLBACK", "true");
    await expect(verifyStorefrontCustomerSession(legacyCustomerRaw)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("isolates count_portal tokens and supports legacy raw fallback", async () => {
    const tok = await signCountToken(12, 34);
    expect(decodeProtectedHeader(tok).kid).toBe(jwtDomainKid("count_portal"));
    expect(await verifyCountToken(tok)).toEqual({ sid: 12, aid: 34 });

    const crossDomain = await new SignJWT({ k: "stk", sid: 12, aid: 34 })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: jwtDomainKid("session") })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(deriveDomainJwtKey(TEST_JWT_SECRET, "session"));
    expect(await verifyCountToken(crossDomain)).toBeNull();

    const legacyRawCount = await new SignJWT({ k: "stk", sid: 9, aid: 7 })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    expect(await verifyCountToken(legacyRawCount)).toEqual({ sid: 9, aid: 7 });

    vi.stubEnv("JWT_DISABLE_RAW_FALLBACK", "true");
    expect(await verifyCountToken(legacyRawCount)).toBeNull();
  });

  it("derives online_order delivery OTP via HKDF domain key and supports legacy verification fallback", () => {
    const createdAt = "2026-12-10T10:00:00.000Z";
    const otp = computeOrderDeliveryOtp("ORD-9001", createdAt);
    expect(otp).toMatch(/^\d{4}$/);
    expect(verifyOrderDeliveryOtp("ORD-9001", createdAt, otp)).toBe(true);

    // Compute pre-rollout legacy OTP and confirm dual verification until fallback disabled
    const legacyKey = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(TEST_JWT_SECRET, "utf8"),
        Buffer.from("alroya.delivery.otp.salt.v1", "utf8"),
        Buffer.from("alroya:delivery-handshake-otp:v1", "utf8"),
        32,
      ),
    );
    const ts = new Date(createdAt).getTime();
    const legacyHmac = createHmac("sha256", legacyKey).update(`ORD-9001:${ts}`).digest("hex");
    const legacyOtp = ((parseInt(legacyHmac.slice(0, 8), 16) % 9000) + 1000).toString();
    expect(verifyOrderDeliveryOtp("ORD-9001", createdAt, legacyOtp)).toBe(true);

    if (legacyOtp !== otp) {
      vi.stubEnv("JWT_DISABLE_RAW_FALLBACK", "true");
      expect(verifyOrderDeliveryOtp("ORD-9001", createdAt, legacyOtp)).toBe(false);
      expect(verifyOrderDeliveryOtp("ORD-9001", createdAt, otp)).toBe(true);
    }
  });

  it("derives realtime_bridge HMAC key from HKDF domain and rejects cross-domain forged frames", async () => {
    const bridge = new RealtimeBridgeManager();
    await bridge.init({
      inMemoryOnly: true,
      isMultiWorker: false,
      secret: TEST_JWT_SECRET,
    });

    const internal = bridge as unknown as {
      serializeBridgeFrame: (p: Record<string, unknown>) => string;
      verifyAndUnwrapBridgeFrame: (p: unknown) => Record<string, unknown> | null;
    };

    const validWire = internal.serializeBridgeFrame({ kind: "work-drain-ack", id: "b1" });
    expect(internal.verifyAndUnwrapBridgeFrame(JSON.parse(validWire))).toMatchObject({
      kind: "work-drain-ack",
      id: "b1",
    });

    // Frame signed with count_portal HKDF key MUST be rejected
    const wrongDomainKey = Buffer.from(deriveDomainJwtKey(TEST_JWT_SECRET, "count_portal"));
    const clean = { kind: "work-drain-ack", id: "forged" };
    const _ts = Date.now();
    const _nonce = randomUUID();
    const _sig = createHmac("sha256", wrongDomainKey)
      .update(`${_ts}:${_nonce}:${JSON.stringify(clean)}`)
      .digest("hex");
    expect(
      internal.verifyAndUnwrapBridgeFrame({ ...clean, _ts, _nonce, _sig }),
    ).toBeNull();
  });
});

describe("S-05: cryptoService direct aad?: string binding & backward-compatible empty-AAD fallback", () => {
  it("binds AES-256-GCM to string aad and blocks cross-context ciphertext transplant", () => {
    const sampleValue = `fixture-channel-payload-${"a".repeat(8)}`;
    const ct = encryptSecret(sampleValue, "channelIntegrations:accessToken:7")!;
    expect(ct.startsWith("v2:k1:")).toBe(true);
    expect(decryptSecret(ct, "channelIntegrations:accessToken:7")).toBe(
      sampleValue,
    );
    expect(() => decryptSecret(ct, "channelIntegrations:accessToken:8")).toThrow();
    expect(() => decryptSecret(ct)).toThrow();
  });

  it("falls back once to empty AAD for legacy v2/v1 records encrypted without AAD unless strictAad is true", () => {
    const sampleLegacyV2 = `fixture-v2-${"b".repeat(8)}`;
    const sampleLegacyV1 = `fixture-v1-${"c".repeat(8)}`;
    const legacyV2EmptyAad = encryptSecret(sampleLegacyV2, { forceV2: true })!;
    expect(legacyV2EmptyAad.startsWith("v2:k1:")).toBe(true);
    const legacyV1 = encryptSecret(sampleLegacyV1)!;
    expect(legacyV1.startsWith("v1:")).toBe(true);

    // Non-breaking upgrade read when caller now passes AAD
    expect(decryptSecret(legacyV2EmptyAad, "integrations:appSecret:1")).toBe(sampleLegacyV2);
    expect(decryptSecret(legacyV1, "integrations:appSecret:1")).toBe(sampleLegacyV1);

    // strictAad: true rejects legacy records that lack the required AAD binding
    expect(() =>
      decryptSecret(legacyV2EmptyAad, "integrations:appSecret:1", { strictAad: true }),
    ).toThrow();
    expect(() =>
      decryptSecret(legacyV2EmptyAad, { aad: "integrations:appSecret:1", strictAad: true }),
    ).toThrow();
    expect(() =>
      decryptSecret(legacyV1, "integrations:appSecret:1", { strictAad: true }),
    ).toThrow();
  });
});

describe("S-06(2): WhatsApp mediaService Bearer isolation & manual redirect DNS-rebinding defense", () => {
  it("sends Bearer ONLY to exact apiHost when custom apiBaseUrl is configured and blocks *.apiHost redirects", async () => {
    expect(shouldSendMediaBearerAuth("https://api.mybsp.io/media/1", "https://api.mybsp.io")).toBe(
      true,
    );
    expect(
      shouldSendMediaBearerAuth("https://cdn.api.mybsp.io/media/1", "https://api.mybsp.io"),
    ).toBe(false);
    expect(
      shouldSendMediaBearerAuth("https://scontent.xx.fbcdn.net/v/1", "https://api.mybsp.io"),
    ).toBe(false);
    expect(
      guardMediaUrl("https://evil.api.mybsp.io/steal", "https://api.mybsp.io", {
        isRedirect: true,
        initialHost: "api.mybsp.io",
      }).ok,
    ).toBe(false);

    // Verify wire headers during fetchInboundMedia when meta.url is on a subdomain != exact apiHost
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push({ url: u, auth: headers.Authorization ?? null });
      if (u.includes("/v18.0/m-sub")) {
        return new Response(
          JSON.stringify({
            url: "https://cdn.api.mybsp.io/blob.jpg",
            mime_type: "image/jpeg",
            file_size: 4,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200 });
    }) as typeof fetch;

    const mockBspCred = `bsp-fixture-${"x".repeat(6)}`;
    const okRes = await fetchInboundMedia(
      { payloadJson: { mediaId: "m-sub", messageId: 10 } },
      { accessToken: mockBspCred, phoneNumberId: "123", apiBaseUrl: "https://api.mybsp.io" },
      mockFetch,
      async () => [{ address: "157.240.22.35", family: 4 }],
    );
    expect(okRes).toEqual({ ok: true });
    expect(seenAuthHeaders[0]?.auth).toBe(`Bearer ${mockBspCred}`);
    expect(seenAuthHeaders[1]?.url).toBe("https://cdn.api.mybsp.io/blob.jpg");
    expect(seenAuthHeaders[1]?.auth).toBeNull();
  });

  it("strips Bearer across Meta CDN redirects and aborts redirect DNS-rebinding to private IPs", async () => {
    const hopAuth: Array<{ url: string; auth: string | null }> = [];
    const redirectFetch = (async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      hopAuth.push({ url: u, auth: headers.Authorization ?? null });
      if (u.includes("/v18.0/m-redir")) {
        return new Response(
          JSON.stringify({
            url: "https://lookaside.fbsbx.com/whatsapp_business/attachments?mid=1",
            mime_type: "image/jpeg",
            file_size: 4,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.startsWith("https://lookaside.fbsbx.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://scontent.xx.fbcdn.net/v/final.jpg" },
        });
      }
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200 });
    }) as typeof fetch;

    // 1) Safe public DNS on both hops -> succeeds and strips Bearer on CDN redirect hop
    const mockMetaCred = `meta-fixture-${"y".repeat(6)}`;
    const safeRes = await fetchInboundMedia(
      { payloadJson: { mediaId: "m-redir", messageId: 11 } },
      { accessToken: mockMetaCred, phoneNumberId: "123", apiBaseUrl: null },
      redirectFetch,
      async () => [{ address: "157.240.22.35", family: 4 }],
    );
    expect(safeRes).toEqual({ ok: true });
    expect(
      hopAuth.find((h) => h.url.startsWith("https://lookaside.fbsbx.com/"))?.auth,
    ).toBe(`Bearer ${mockMetaCred}`);
    expect(
      hopAuth.find((h) => h.url.startsWith("https://scontent.xx.fbcdn.net/"))?.auth,
    ).toBeNull();

    // 2) DNS-Rebinding on redirect hop resolving to 127.0.0.1 -> blocked before socket connect
    const rebindRes = await fetchInboundMedia(
      { payloadJson: { mediaId: "m-redir", messageId: 12 } },
      { accessToken: mockMetaCred, phoneNumberId: "123", apiBaseUrl: null },
      redirectFetch,
      async (host) =>
        host === "scontent.xx.fbcdn.net"
          ? [{ address: "127.0.0.1", family: 4 }]
          : [{ address: "157.240.22.35", family: 4 }],
    );
    expect(rebindRes.ok).toBe(false);
  });
});

describe("S-03: Storefront customization per-IP orphan quota, 24h TTL & Arabic Turnstile text", () => {
  it("enforces 24h orphan TTL and isolates per-IP upload quotas without locking out other customers", () => {
    expect(ORPHAN_ASSET_TTL_MS).toBe(24 * 60 * 60 * 1000);
    const baseNow = 1_700_000_000_000;

    for (let i = 0; i < 15; i++) {
      expect(() =>
        assertCustomizationUploadIpQuota("203.0.113.50", { nowMs: baseNow + i * 100 }),
      ).not.toThrow();
    }

    // 16th upload from same IP (including IPv4-mapped IPv6 form) is rate-limited
    expect(() =>
      assertCustomizationUploadIpQuota("::ffff:203.0.113.50", { nowMs: baseNow + 2_000 }),
    ).toThrowError(/تجاوز الحدّ المؤقت/);

    // Different customer IP is NOT blocked by attacker IP
    expect(() =>
      assertCustomizationUploadIpQuota("198.51.100.99", { nowMs: baseNow + 2_000 }),
    ).not.toThrow();

    // Missing requestedIp in unit-test contexts skips per-IP lock gracefully
    expect(() => assertCustomizationUploadIpQuota(null, { nowMs: baseNow + 2_000 })).not.toThrow();
    expect(() =>
      assertCustomizationUploadIpQuota(undefined, { nowMs: baseNow + 2_000 }),
    ).not.toThrow();

    // After 15-minute sliding window expires, quota recovers automatically
    expect(() =>
      assertCustomizationUploadIpQuota("203.0.113.50", {
        nowMs: baseNow + CUSTOMIZATION_ORPHAN_QUOTA_WINDOW_MS + 5_000,
      }),
    ).not.toThrow();
  });

  it("uses localized Arabic التحقق الأمني instead of literal Turnstile in requestAccountDeletion error", () => {
    const routerSrc = readFileSync(
      new URL("../../routers/storefrontRouter.ts", import.meta.url),
      "utf8",
    );
    expect(routerSrc).not.toContain("فحص الأمان Turnstile");
    expect(routerSrc).toContain("إتمام التحقق الأمني قبل إرسال طلب حذف الحساب");
  });
});

describe("W-03: shared/sensitiveDataMasking role & owner enforcement", () => {
  it("masks purchase cost for non-cost roles and reveals for admin/manager/accountant/owner", () => {
    expect(maskPurchaseCost("2500.00", "cashier")).toBe(MASKED_COST_PLACEHOLDER);
    expect(maskPurchaseCost("2500.00", "warehouse")).toBe(MASKED_COST_PLACEHOLDER);
    expect(maskPurchaseCost("2500.00", null)).toBe(MASKED_COST_PLACEHOLDER);
    expect(maskPurchaseCost("2500.00", "admin")).toBe("2500.00");
    expect(maskPurchaseCost("2500.00", "accountant")).toBe("2500.00");
    expect(maskPurchaseCost("2500.00", { role: "cashier", isOwner: true })).toBe("2500.00");
    expect(maskPurchaseCost(null, "admin")).toBeNull();
  });

  it("masks supplier & customer phones according to role and record ownership", () => {
    expect(maskSupplierPhone("+9647701234567", "purchasing_specialist")).toBe("+9647701234567");
    expect(maskSupplierPhone("+9647701234567", "cashier")).toBe("+964•••••••567");

    expect(maskCustomerPhone("07809998877", "admin")).toBe("07809998877");
    expect(maskCustomerPhone("07809998877", { role: "cashier", userId: 10 }, { ownerUserId: 10 })).toBe(
      "07809998877",
    );
    expect(maskCustomerPhone("07809998877", { role: "cashier", userId: 10 }, { ownerUserId: 99 })).toBe(
      "078•••••877",
    );
  });

  it("redacts secret tokens completely for non-admins and shows bounded tail only to admin/owner", () => {
    const token = `sample_credential_${"z".repeat(10)}7890`;
    expect(maskSecretToken(token, "cashier")).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(maskSecretToken(token, "manager")).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(maskSecretToken(token, "admin")).toBe("••••••••7890");
    expect(maskSecretToken("short123", "admin")).toBe("••••••••");
    expect(maskSecretToken("", "admin")).toBeNull();
  });
});
