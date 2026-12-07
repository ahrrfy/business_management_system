import crypto from "node:crypto";
import { decodeProtectedHeader, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../db", () => ({ getDb: () => null }));
import { deriveDomainJwtKey, jwtDomainKid } from "../jwtKeys";
import {
  computeSessionFingerprint,
  isLegacySessionAllowed,
  signSession,
  verifySession,
} from "../session";
import { signTwoFactorTicket, verifyTwoFactorTicket } from "../twoFactorTicket";
import { signKioskSession, verifyKioskSession } from "../kioskSession";
import { issueNativeDeviceChallenge } from "../deviceProof";
import { generateRecoveryCode } from "../totp";
import {
  issueOfflineShiftCaptureGrant,
  verifyOfflineCaptureProofServer,
} from "../../lib/offlineCaptureGrant";
import {
  buildOfflineCaptureProofPreimageV4,
  buildOfflineCaptureProofPreimageV5,
  type OfflineCaptureProofFields,
} from "../../../shared/offlineCaptureProof";
import {
  invoiceBarcodeSet,
  onlineOrderLabelToken,
  verifyOnlineOrderLabelToken,
  verifyPayload,
} from "../../services/barcodeService";
import { computeOrderDeliveryOtp } from "../../services/onlineOrderService";
import { RealtimeBridgeManager } from "../../realtime/bridge";

const TEST_JWT_SECRET =
  "a".repeat(32) + "b".repeat(32);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("CRYPTO-01: HKDF-SHA256 JWT domain separation & backwards compatibility", () => {
  it("mints distinct domain keys & kids and rejects cross-domain token reuse cryptographically", async () => {
    vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
    const req = { headers: { "user-agent": "crypto-hardening-ua" } };

    const sessionJwt = await signSession(7, 60_000, req, undefined, undefined, 99);
    const twoFaJwt = await signTwoFactorTicket({ uid: 7, remember: false }, req);
    const kioskJwt = await signKioskSession(3, 1, "ksk_abc");
    const nativeChallenge = await issueNativeDeviceChallenge(Date.now());

    expect(decodeProtectedHeader(sessionJwt).kid).toBe(jwtDomainKid("session"));
    expect(decodeProtectedHeader(twoFaJwt).kid).toBe(jwtDomainKid("2fa-ticket"));
    expect(decodeProtectedHeader(kioskJwt).kid).toBe(jwtDomainKid("kiosk-session"));
    expect(decodeProtectedHeader(nativeChallenge.ticket).kid).toBe(
      jwtDomainKid("native-device-challenge"),
    );

    // Distinct derived keys across domains
    expect(
      Buffer.from(deriveDomainJwtKey(TEST_JWT_SECRET, "session")).equals(
        Buffer.from(deriveDomainJwtKey(TEST_JWT_SECRET, "2fa-ticket")),
      ),
    ).toBe(false);

    // Even a token with identical claims signed under the 2fa-ticket HKDF key MUST fail session verification
    const forgedSessionWith2faKey = await new SignJWT({
      uid: 7,
      sid: 99,
      fp: computeSessionFingerprint(req),
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: jwtDomainKid("2fa-ticket") })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(deriveDomainJwtKey(TEST_JWT_SECRET, "2fa-ticket"));
    expect(await verifySession(forgedSessionWith2faKey, req)).toBeNull();

    // Valid round-trips succeed
    expect(await verifySession(sessionJwt, req)).toMatchObject({ uid: 7, sid: 99 });
    expect(await verifyTwoFactorTicket(twoFaJwt, req)).toMatchObject({ uid: 7 });
    expect(await verifyKioskSession(kioskJwt)).toMatchObject({ deviceId: 3, branchId: 1 });
  });

  it("preserves backwards-compatible verification for legacy raw-JWT_SECRET tokens unless disabled", async () => {
    vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
    const req = { headers: { "user-agent": "legacy-ua" } };
    const legacyRawToken = await new SignJWT({
      uid: 11,
      sid: 5,
      tv: 3,
      fp: computeSessionFingerprint(req),
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const verified = await verifySession(legacyRawToken, req);
    expect(verified).toMatchObject({ uid: 11, sid: 5, tokenVersion: 3 });

    vi.stubEnv("JWT_DISABLE_RAW_FALLBACK", "true");
    expect(await verifySession(legacyRawToken, req)).toBeNull();
  });
});

describe("CRYPTO-09 / APP-08: barcodeService & delivery OTP fail-closed + 128-bit HMAC upgrade", () => {
  it("fails closed when BARCODE_SECRET is missing outside development/test", () => {
    vi.stubEnv("NODE_ENV", "staging");
    vi.stubEnv("BARCODE_SECRET", "");
    expect(() => onlineOrderLabelToken("ORD-100001")).toThrow(/BARCODE_SECRET/);

    vi.stubEnv("NODE_ENV", "production");
    expect(() => onlineOrderLabelToken("ORD-100001")).toThrow(/BARCODE_SECRET/);
  });

  it("signs new barcodes and label tokens with 128-bit (32 hex) HMAC while verifying legacy 48-bit (12 hex)", async () => {
    const secret = "c".repeat(64);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BARCODE_SECRET", secret);

    const labelTok = onlineOrderLabelToken("ORD-555");
    expect(labelTok).toMatch(/^[a-f0-9]{32}$/);
    expect(verifyOnlineOrderLabelToken("ORD-555", labelTok)).toBe(true);
    // Legacy 12-char prefix still verifies
    expect(verifyOnlineOrderLabelToken("ORD-555", labelTok.slice(0, 12))).toBe(true);
    expect(verifyOnlineOrderLabelToken("ORD-555", "0".repeat(32))).toBe(false);

    const inv = invoiceBarcodeSet({
      invoiceNumber: "INV-2026-1",
      invoiceDate: "2026-12-07",
      total: "25000",
      branchId: 1,
    });
    const parts = inv.qrPayload.split("|");
    expect(parts[5]).toMatch(/^[a-f0-9]{32}$/);
    expect((await verifyPayload(inv.qrPayload, { allowUnsignedDbFallback: false })).valid).toBe(true);

    // Legacy 12-char barcode QR remains valid
    const legacyQr = [...parts.slice(0, 5), parts[5].slice(0, 12)].join("|");
    expect((await verifyPayload(legacyQr, { allowUnsignedDbFallback: false })).valid).toBe(true);
  });

  it("fails closed on computeOrderDeliveryOtp outside dev/test and isolates DELIVERY_OTP_SECRET", () => {
    vi.stubEnv("NODE_ENV", "staging");
    vi.stubEnv("DELIVERY_OTP_SECRET", "");
    vi.stubEnv("JWT_SECRET", "");
    expect(() => computeOrderDeliveryOtp("ORD-1", "2026-12-07T00:00:00Z")).toThrow(
      /DELIVERY_OTP_SECRET/,
    );

    vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
    const otpFromJwt = computeOrderDeliveryOtp("ORD-1", "2026-12-07T00:00:00Z");
    expect(otpFromJwt).toMatch(/^\d{4}$/);

    vi.stubEnv("DELIVERY_OTP_SECRET", "d".repeat(64));
    const otpFromDedicated = computeOrderDeliveryOtp("ORD-1", "2026-12-07T00:00:00Z");
    expect(otpFromDedicated).toMatch(/^\d{4}$/);
  });
});

describe("CRYPTO-10 & APP-10: legacy sessions, TOTP RNG, offline V4 gate, bridge auth", () => {
  it("disables legacy sid-less sessions by default in production unless explicitly opted in", () => {
    expect(isLegacySessionAllowed(false, { NODE_ENV: "production" })).toBe(false);
    expect(
      isLegacySessionAllowed(false, { NODE_ENV: "production", ALLOW_LEGACY_SESSIONS: "true" }),
    ).toBe(true);
    expect(isLegacySessionAllowed(true, { NODE_ENV: "production" })).toBe(true);
    expect(isLegacySessionAllowed(false, {})).toBe(true);
  });

  it("generates unbiased TOTP recovery codes strictly within the 31-char alphabet", () => {
    for (let i = 0; i < 50; i++) {
      const code = generateRecoveryCode();
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/);
    }
  });

  it("rejects legacy V4 offline capture proofs by default and accepts only when explicitly enabled", () => {
    vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
    const nowMs = Date.now();
    const grant = issueOfflineShiftCaptureGrant({
      userId: 5,
      branchId: 1,
      shiftId: 10,
      nowMs,
    });
    const fields: OfflineCaptureProofFields = {
      kind: "SALE",
      keyId: grant.keyId,
      grantId: grant.grantId,
      grantIssuedAtMs: grant.issuedAtServerMs,
      grantExpiresAtMs: grant.expiresAtServerMs,
      grantToken: grant.grantToken,
      clientRequestId: "req-v4-gate-1",
      offlineReceiptNumber: "OFF-1-12345678-1",
      capturedAt: new Date(nowMs + 1000).toISOString(),
      branchId: 1,
      capturedShiftId: 10,
      capturedByUserId: 5,
      payload: {
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { amount: "100.00", method: "CASH" },
      },
    };
    const keyBuf = Buffer.from(grant.captureKeyHex, "hex");
    const v5Proof = crypto
      .createHmac("sha256", keyBuf)
      .update(buildOfflineCaptureProofPreimageV5(fields), "utf8")
      .digest("hex");
    const v4Proof = crypto
      .createHmac("sha256", keyBuf)
      .update(buildOfflineCaptureProofPreimageV4(fields), "utf8")
      .digest("hex");

    expect(verifyOfflineCaptureProofServer(v5Proof, fields, { serverNowMs: nowMs + 2000 })).toEqual({
      ok: true,
    });
    expect(verifyOfflineCaptureProofServer(v4Proof, fields, { serverNowMs: nowMs + 2000 })).toMatchObject({
      ok: false,
      code: "INVALID_ROW_HMAC_PROOF",
    });

    vi.stubEnv("ALLOW_LEGACY_OFFLINE_PROOF_V4", "true");
    expect(verifyOfflineCaptureProofServer(v4Proof, fields, { serverNowMs: nowMs + 2000 })).toEqual({
      ok: true,
    });
  });

  it("fails closed in RealtimeBridgeManager when multi-worker secret is empty outside test env", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("REALTIME_BRIDGE_SECRET", "");
    vi.stubEnv("INTERNAL_PROXY_SECRET", "");
    vi.stubEnv("JWT_SECRET", "");
    const bridge = new RealtimeBridgeManager();
    await expect(
      bridge.init({ isMultiWorker: true, isHub: true, inMemoryOnly: false }),
    ).rejects.toThrow(/required for multi-worker realtime bridge/);
  });
});
