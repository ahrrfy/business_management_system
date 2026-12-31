import crypto from "node:crypto";

/**
 * AES-256-GCM لِتَشفير secrets التَكاملات وأسرار 2FA داخل DB — شَريحة #6 (ترقية v2 مع AAD + Keyring).
 *
 * المفاتيح في .env:
 *   - `INTEGRATIONS_ENCRYPTION_KEYRING="k2:<64hex|44b64>,k1:<64hex|44b64>"` (موصى به للتدوير السلس؛ أوّل مفتاح هو النشط للكتابة).
 *   - أو `INTEGRATIONS_ENCRYPTION_KEY` (مفتاح واحد 32 بايت، يُعامل كمعرّف `k1` للتوافق الإرثي).
 *
 * الصيغ المُخَزَّنة:
 *   - `v2:<keyId>:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>` — مع ربط AAD بسياق الصف/العمود (يمنع زرع النص المشفّر عبر الصفوف).
 *   - `v1:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>` — صيغة إرثية مقروءة بالكامل بلا كسر للسجلات القديمة.
 */

const KEY_ENV = "INTEGRATIONS_ENCRYPTION_KEY";
const KEYRING_ENV = "INTEGRATIONS_ENCRYPTION_KEYRING";
const ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const LEGACY_SCHEME_VERSION = "v1";
const V2_SCHEME_VERSION = "v2";
const DEFAULT_KEY_ID = "k1";
const KEY_ID_RE = /^[a-zA-Z0-9_-]{1,24}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface CryptoContextOptions {
  /** Associated Authenticated Data binding ciphertext to a specific table/column/entity scope. */
  aad?: string;
  /** Force v2 output even when only single INTEGRATIONS_ENCRYPTION_KEY is set without AAD. */
  forceV2?: boolean;
  /**
   * Reject fallback to empty AAD `""` or legacy `v1` when a non-empty `aad` is supplied.
   * Defaults to `true` whenever a non-empty `aad` is provided (fail-closed).
   */
  strictAad?: boolean;
  /** Explicit opt-in to fall back to empty AAD / legacy `v1` during controlled migration reads. */
  allowLegacyEmptyAad?: boolean;
}

function normalizeCryptoOptions(
  contextOrAad?: string | CryptoContextOptions,
  extra?: { strictAad?: boolean; allowLegacyEmptyAad?: boolean },
): { aad: string | undefined; forceV2: boolean; strictAad: boolean } {
  const aad = typeof contextOrAad === "string" ? contextOrAad : contextOrAad?.aad;
  const forceV2 = typeof contextOrAad === "string" ? false : Boolean(contextOrAad?.forceV2);
  const explicitStrict =
    typeof contextOrAad === "string"
      ? extra?.strictAad
      : (contextOrAad?.strictAad ?? extra?.strictAad);
  const allowLegacy =
    typeof contextOrAad === "string"
      ? Boolean(extra?.allowLegacyEmptyAad)
      : Boolean(contextOrAad?.allowLegacyEmptyAad ?? extra?.allowLegacyEmptyAad);
  const hasNonEmptyAad = typeof aad === "string" && aad.length > 0;
  const strictAad =
    explicitStrict !== undefined
      ? Boolean(explicitStrict)
      : hasNonEmptyAad && !allowLegacy;
  return { aad, forceV2, strictAad };
}

interface CryptoKeyring {
  activeKeyId: string;
  hasExplicitKeyring: boolean;
  keys: Map<string, Buffer>;
}

let cachedKeyring: CryptoKeyring | null = null;

function decodeKeyMaterial(rawValue: string, label: string): Buffer {
  const raw = rawValue.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, "hex");
  } else if (raw.length > 0 && STRICT_BASE64_RE.test(raw)) {
    key = Buffer.from(raw, "base64");
  } else {
    throw new Error(`${label} يَجب أن يَكون 64-char hex أو 32-byte base64 صالحاً`);
  }
  if (key.length !== 32) {
    throw new Error(`${label} يَجب أن يَكون 32 bytes (256-bit)؛ المُعطى ${key.length} bytes`);
  }
  return key;
}

/** يَجلب حلقة المفاتيح مِن .env ويُتحَقّق مِن أطوالها. مَخفي عبر cache لِتَجَنّب re-decode في كل عَملية. */
function loadKeyring(): CryptoKeyring {
  if (cachedKeyring) return cachedKeyring;

  const keyringRaw = process.env[KEYRING_ENV]?.trim();
  const singleRaw = process.env[KEY_ENV]?.trim();
  const keys = new Map<string, Buffer>();
  let activeKeyId = "";

  if (keyringRaw) {
    const entries = keyringRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const idx = entry.indexOf(":");
      if (idx <= 0 || idx === entry.length - 1) {
        throw new Error(`Malformed ${KEYRING_ENV} entry (expected keyId:secret)`);
      }
      const keyId = entry.slice(0, idx).trim();
      const rawSecret = entry.slice(idx + 1).trim();
      if (!KEY_ID_RE.test(keyId)) {
        throw new Error(`Invalid keyId in ${KEYRING_ENV}: ${keyId}`);
      }
      const key = decodeKeyMaterial(rawSecret, `${KEYRING_ENV}[${keyId}]`);
      if (!activeKeyId) activeKeyId = keyId;
      keys.set(keyId, key);
    }
    if (!activeKeyId || keys.size === 0) {
      throw new Error(`${KEYRING_ENV} resolved zero usable keys`);
    }
    // Keep legacy INTEGRATIONS_ENCRYPTION_KEY decryptable under k1 if not already overridden in keyring.
    if (singleRaw && !keys.has(DEFAULT_KEY_ID)) {
      keys.set(DEFAULT_KEY_ID, decodeKeyMaterial(singleRaw, KEY_ENV));
    }
    cachedKeyring = { activeKeyId, hasExplicitKeyring: true, keys };
    return cachedKeyring;
  }

  if (!singleRaw) {
    throw new Error(
      `${KEY_ENV} (أو ${KEYRING_ENV}) غَير مَضبوط في .env. ولّد مُفتاحاً 32 bytes: ` +
        `\`openssl rand -hex 32\` ⇒ ضَع النَتيجة في .env.`,
    );
  }
  const key = decodeKeyMaterial(singleRaw, KEY_ENV);
  keys.set(DEFAULT_KEY_ID, key);
  cachedKeyring = { activeKeyId: DEFAULT_KEY_ID, hasExplicitKeyring: false, keys };
  return cachedKeyring;
}

/** يَختبر أن المفتاح/الحلقة مضبوطة — لِفَحص isReady في الشاشة قَبل عَرض حُقول الإدخال. */
export function isCryptoReady(): boolean {
  try {
    loadKeyring();
    return true;
  } catch {
    return false;
  }
}

/**
 * يُشَفّر نَصّاً عادياً. null/empty ⇒ null (لا نُخَزّن قِيَماً فارِغة مُشَفَّرة).
 * - عند تمرير `options.aad` أو ضبط `INTEGRATIONS_ENCRYPTION_KEYRING` أو `options.forceV2`:
 *   يُصدر صيغة `v2:<keyId>:<iv>:<tag>:<ciphertext>` مع ربط AAD.
 * - الاستدعاء الإرثي دون AAD ودون keyring يُبقي صيغة `v1:<iv>:<tag>:<ciphertext>` للتوافق الكامل.
 */
export function encryptSecret(
  plaintext: string | null | undefined,
  contextOrAad?: string | CryptoContextOptions,
): string | null {
  if (!plaintext) return null;
  const opts = normalizeCryptoOptions(contextOrAad);
  const keyring = loadKeyring();
  const key = keyring.keys.get(keyring.activeKeyId)!;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const hasNonEmptyAad = typeof opts.aad === "string" && opts.aad.length > 0;
  const useV2 = Boolean(hasNonEmptyAad || keyring.hasExplicitKeyring || opts.forceV2);

  if (useV2) {
    const aad = hasNonEmptyAad ? opts.aad! : "";
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  if (useV2) {
    return [
      V2_SCHEME_VERSION,
      keyring.activeKeyId,
      iv.toString("base64"),
      tag.toString("base64"),
      enc.toString("base64"),
    ].join(":");
  }
  return [
    LEGACY_SCHEME_VERSION,
    iv.toString("base64"),
    tag.toString("base64"),
    enc.toString("base64"),
  ].join(":");
}

function decryptWithKey(
  key: Buffer,
  iv: Buffer,
  tag: Buffer,
  enc: Buffer,
  aad?: string,
): string {
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  if (aad !== undefined) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
  return dec.toString("utf8");
}

/**
 * يَفُكّ تَشفير قِيمة مُخَزَّنة (`v2:` مع AAD + keyId أو `v1:` الإرثية).
 * throws لو ciphertext مُتَلاعَب به أو AAD غير مطابق أو مُفتاح خَطأ.
 */
export function decryptSecret(
  stored: string | null | undefined,
  contextOrAad?: string | CryptoContextOptions,
  extraOptions?: { strictAad?: boolean; allowLegacyEmptyAad?: boolean },
): string | null {
  if (!stored) return null;
  const opts = normalizeCryptoOptions(contextOrAad, extraOptions);
  const requestedAad = opts.aad ?? "";
  const parts = stored.split(":");
  const version = parts[0];

  if (version === V2_SCHEME_VERSION) {
    if (parts.length !== 5) {
      if (parts.length === 4) {
        throw new Error(`Unknown encryption scheme version: ${version}`);
      }
      throw new Error(`Encrypted secret malformed (expected 5 parts for v2, got ${parts.length})`);
    }
    const [, keyId, ivB64, tagB64, encB64] = parts;
    if (!KEY_ID_RE.test(keyId)) {
      throw new Error(`Invalid encryption keyId: ${keyId}`);
    }
    const keyring = loadKeyring();
    const key = keyring.keys.get(keyId);
    if (!key) {
      throw new Error(`Unknown encryption keyId: ${keyId}`);
    }
    const iv = Buffer.from(ivB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    const enc = Buffer.from(encB64, "base64");
    if (iv.length !== IV_BYTES) throw new Error(`IV length mismatch: ${iv.length}`);
    if (tag.length !== TAG_BYTES) throw new Error(`Auth tag length mismatch: ${tag.length}`);
    try {
      return decryptWithKey(key, iv, tag, enc, requestedAad);
    } catch (primaryErr) {
      if (requestedAad.length > 0 && !opts.strictAad) {
        return decryptWithKey(key, iv, tag, enc, "");
      }
      throw primaryErr;
    }
  }

  if (parts.length !== 4) {
    throw new Error(`Encrypted secret malformed (expected 4 parts, got ${parts.length})`);
  }
  if (version !== LEGACY_SCHEME_VERSION) {
    throw new Error(`Unknown encryption scheme version: ${version}`);
  }
  if (opts.strictAad && requestedAad.length > 0) {
    throw new Error("Strict AAD verification rejected legacy v1 ciphertext without AAD");
  }
  const [, ivB64, tagB64, encB64] = parts;
  const keyring = loadKeyring();
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const enc = Buffer.from(encB64, "base64");
  if (iv.length !== IV_BYTES) throw new Error(`IV length mismatch: ${iv.length}`);
  if (tag.length !== TAG_BYTES) throw new Error(`Auth tag length mismatch: ${tag.length}`);

  // Legacy v1 rows had no keyId or AAD: try k1 first, then remaining keyring keys for seamless rotation.
  const orderedKeys: Buffer[] = [];
  const defaultKey = keyring.keys.get(DEFAULT_KEY_ID);
  if (defaultKey) orderedKeys.push(defaultKey);
  for (const [id, candidate] of Array.from(keyring.keys.entries())) {
    if (id !== DEFAULT_KEY_ID) orderedKeys.push(candidate);
  }
  let lastError: unknown;
  for (const key of orderedKeys) {
    try {
      return decryptWithKey(key, iv, tag, enc);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to decrypt v1 secret");
}

/** قِناع آمن لِلعَرض في الواجهة (آخر 4 أحرف فَقط). للنُسخ الفارِغة ⇒ null. */
export function maskSecret(plaintextOrNull: string | null): string | null {
  if (!plaintextOrNull) return null;
  const len = plaintextOrNull.length;
  if (len <= 4) return "•".repeat(len);
  return "•".repeat(Math.min(len - 4, 8)) + plaintextOrNull.slice(-4);
}

/** Reset cache — لِلاختبارات فَقط. لا يُستَعمل في الإنتاج. */
export function __resetKeyCacheForTests() {
  cachedKeyring = null;
}
