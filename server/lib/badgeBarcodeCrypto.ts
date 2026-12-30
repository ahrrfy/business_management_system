import { createHmac, hkdfSync, randomInt, timingSafeEqual } from "node:crypto";

const BADGE_HKDF_INFO = "alroya:badge-barcode:v1";
const DEV_FALLBACK_SECRET = "alroya-dev-local-badge-secret-v1";
const LEGACY_PLAINTEXT_BADGE_RE = /^MGR-\d+-\d+$/i;
const DIGEST_BADGE_RE = /^[0-9a-f]{64}$/;

function isStrongBadgeSecret(raw: string | undefined): boolean {
  const value = raw?.trim() ?? "";
  return (
    Buffer.byteLength(value, "utf8") >= 32 &&
    value !== DEV_FALLBACK_SECRET &&
    !/^(?:change|default|example|placeholder|secret|test|alroya-dev)/i.test(value)
  );
}

export function resolveBadgeKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const trimmed = env.JWT_SECRET?.trim();
  const isDevOrTest = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  if (!isDevOrTest) {
    if (!isStrongBadgeSecret(trimmed)) {
      throw new Error("BADGE_SECRET_MISSING_OR_WEAK_IN_PRODUCTION");
    }
    return Buffer.from(hkdfSync("sha256", trimmed!, "", BADGE_HKDF_INFO, 32));
  }
  const secret = trimmed || DEV_FALLBACK_SECRET;
  return Buffer.from(hkdfSync("sha256", secret, "", BADGE_HKDF_INFO, 32));
}

/** يطبّع رمز شارة المدير الممسوح قبل حساب البصمة أو المقارنة. */
export function normalizeBadgeBarcode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * يحسب بصمة HMAC-SHA256 أحادية الاتجاه بطول 64 محرفاً سداسياً عشرياً (تلائم `varchar(64) UNIQUE`
 * دون هجرة مخطط، ومنفصلة تماماً عن بادئة `MGR-` النصية).
 */
export function hashBadgeBarcode(rawBarcode: string): string {
  const normalized = normalizeBadgeBarcode(rawBarcode);
  return createHmac("sha256", resolveBadgeKey()).update(normalized).digest("hex");
}

/** يولّد شارة مدير عالية العشوائية (16 رقماً عشوائياً مشفراً ≈ 53 بت) متوافقة مع ماسحات Code128. */
export function generateHighEntropyBadgeCode(userId: number): string {
  let digits = "";
  for (let i = 0; i < 16; i += 1) {
    digits += String(randomInt(0, 10));
  }
  return `MGR-${userId}-${digits}`;
}

/** هل يطابق النص صيغة رمز شارة مدير ممسوح (`MGR-<userId>-<digits>`)؟ */
export function isPlaintextManagerBadgeFormat(raw: string): boolean {
  return LEGACY_PLAINTEXT_BADGE_RE.test(raw.trim());
}

/** مقارنة زمن-ثابت تدعم البصمات المشفّرة (`64 hex`) والشارات المطبوعة سابقاً (`MGR-...`) دون قبول البصمة كرمز خام. */
export function matchesStoredBadgeBarcode(
  storedValue: string | null | undefined,
  presentedRawBarcode: string,
): boolean {
  if (!storedValue) return false;
  const normalized = normalizeBadgeBarcode(presentedRawBarcode);
  if (!LEGACY_PLAINTEXT_BADGE_RE.test(normalized)) {
    return false;
  }
  const trimmedStored = storedValue.trim();
  if (DIGEST_BADGE_RE.test(trimmedStored)) {
    const expectedHash = hashBadgeBarcode(normalized);
    const storedBuf = Buffer.from(trimmedStored, "utf8");
    const hashBuf = Buffer.from(expectedHash, "utf8");
    return storedBuf.length === hashBuf.length && timingSafeEqual(storedBuf, hashBuf);
  }
  if (LEGACY_PLAINTEXT_BADGE_RE.test(trimmedStored)) {
    const legacyBuf = Buffer.from(trimmedStored.toUpperCase(), "utf8");
    const normBuf = Buffer.from(normalized, "utf8");
    return legacyBuf.length === normBuf.length && timingSafeEqual(legacyBuf, normBuf);
  }
  return false;
}
