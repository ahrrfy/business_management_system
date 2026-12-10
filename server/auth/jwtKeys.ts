import { hkdfSync, timingSafeEqual } from "node:crypto";
import { decodeProtectedHeader, jwtVerify, type JWTVerifyOptions, type JWTVerifyResult } from "jose";

export type JwtKeyDomain =
  | "session"
  | "2fa-ticket"
  | "kiosk-session"
  | "native-device-challenge"
  | "maintenance_restore"
  | "storefront_customer"
  | "count_portal"
  | "online_order"
  | "realtime_bridge";

const HKDF_SALT = Buffer.from("alroya.jwt.domain-separation.v1", "utf8");
const KID_PREFIX = "hkdf-v1:";

export function jwtDomainKid(domain: JwtKeyDomain): string {
  return `${KID_PREFIX}${domain}`;
}

export function deriveDomainJwtKey(rawSecret: string, domain: JwtKeyDomain): Uint8Array {
  const derived = hkdfSync(
    "sha256",
    Buffer.from(rawSecret, "utf8"),
    HKDF_SALT,
    Buffer.from(`alroya:jwt:${domain}:v1`, "utf8"),
    32,
  );
  return new Uint8Array(derived);
}

export function getJwtSigningMaterial(
  domain: JwtKeyDomain,
  errorMessage = "JWT_SECRET is required",
): { key: Uint8Array; kid: string } {
  const rawSecret = process.env.JWT_SECRET;
  if (!rawSecret) {
    throw new Error(errorMessage);
  }
  return {
    key: deriveDomainJwtKey(rawSecret, domain),
    kid: jwtDomainKid(domain),
  };
}

export function isJwtRawFallbackDisabled(): boolean {
  return (
    process.env.JWT_DISABLE_RAW_FALLBACK === "true" ||
    process.env.JWT_DISABLE_RAW_FALLBACK === "1"
  );
}

export async function verifyDomainJwtWithSecret(
  token: string,
  rawSecret: string,
  domain: JwtKeyDomain,
  options: JWTVerifyOptions,
): Promise<JWTVerifyResult> {
  const expectedKid = jwtDomainKid(domain);
  let headerKid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    headerKid = typeof header.kid === "string" ? header.kid : undefined;
  } catch {
    // Let jwtVerify reject malformed tokens uniformly.
  }

  if (headerKid?.startsWith(KID_PREFIX)) {
    if (headerKid !== expectedKid) {
      throw new Error("JWT domain key mismatch");
    }
    return jwtVerify(token, deriveDomainJwtKey(rawSecret, domain), options);
  }

  try {
    return await jwtVerify(token, deriveDomainJwtKey(rawSecret, domain), options);
  } catch (primaryErr) {
    if (isJwtRawFallbackDisabled()) {
      throw primaryErr;
    }
    const rawKey = new TextEncoder().encode(rawSecret);
    return jwtVerify(token, rawKey, options);
  }
}

/**
 * Verifies a JWT using the domain-separated HKDF key first.
 * - Tokens minted with `kid: "hkdf-v1:<domain>"` MUST match this exact domain and NEVER fall back to raw `JWT_SECRET`.
 * - Legacy pre-rollout tokens without an `hkdf-v1:` `kid` fall back to raw `JWT_SECRET` unless
 *   `JWT_DISABLE_RAW_FALLBACK` is enabled, ensuring zero-downtime rollout.
 */
export async function verifyDomainJwt(
  token: string,
  domain: JwtKeyDomain,
  options: JWTVerifyOptions,
  errorMessage = "JWT_SECRET is required",
): Promise<JWTVerifyResult> {
  const rawSecret = process.env.JWT_SECRET;
  if (!rawSecret) {
    throw new Error(errorMessage);
  }
  return verifyDomainJwtWithSecret(token, rawSecret, domain, options);
}

export function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
