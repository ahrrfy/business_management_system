import { offlineDb } from "./offline/db";
import { decryptJsonWithKey, encryptJsonWithKey } from "./offline/crypto";

export interface FinancialIntentScope {
  companyId: number | null;
  userId: number;
  branchId: number;
  operation: "SALES_PAYMENT" | "SUPPLIER_SETTLEMENT" | "DIGITAL_RECEPTION" | "DIGITAL_POS" | "DIGITAL_INVOICE";
  target: string;
}

export interface FinancialIntent<T> {
  id: string;
  createdAt: string;
  payload: T;
}

const KEY_NAME = "financial-intents-aes-v1";

export function financialIntentScopeKey(scope: FinancialIntentScope): string {
  if (
    !Number.isSafeInteger(scope.userId) ||
    scope.userId <= 0 ||
    !Number.isSafeInteger(scope.branchId) ||
    scope.branchId <= 0 ||
    (scope.companyId !== null &&
      (!Number.isSafeInteger(scope.companyId) || scope.companyId <= 0)) ||
    !(scope.operation === "DIGITAL_POS" ? /^tab:[1-9]\d{0,15}$/.test(scope.target)
      : scope.operation === "DIGITAL_INVOICE" ? /^tab:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(scope.target)
      : scope.operation === "DIGITAL_RECEPTION" ? scope.target === "workspace"
      : ["SALES_PAYMENT","SUPPLIER_SETTLEMENT"].includes(scope.operation) && /^(?:invoice:[1-9]\d*|workspace)$/.test(scope.target))
  ) {
    throw new Error("تعذّر تحديد هوية محاولة الدفع؛ أعد تسجيل الدخول.");
  }
  return `financial-intent:v1:${scope.companyId === null ? "single" : `company-${scope.companyId}`}:user-${scope.userId}:branch-${scope.branchId}:${scope.operation}:${scope.target}`;
}

/** Discover pending envelopes after a blank cart/different default branch; only scoped keys are read. */
export async function digitalWorkspaceScopes(scope: FinancialIntentScope): Promise<FinancialIntentScope[]> {
  const base = financialIntentScopeKey(scope).split(":branch-")[0] + ":branch-";
  const keys = await offlineDb.meta.where("key").startsWith(base).primaryKeys();
  return keys.flatMap(key => {
    const match = /^(\d+):(DIGITAL_POS|DIGITAL_INVOICE):(tab:.+)$/.exec(key.slice(base.length));
    if (!match || match[2] !== scope.operation || (scope.operation === "DIGITAL_POS" ? Number(match[1]) !== scope.branchId : match[3] !== scope.target)) return [];
    return [{...scope, branchId:Number(match[1]), target:match[3]}];
  });
}

async function encryptionKey(create: boolean): Promise<CryptoKey> {
  const existing = await offlineDb.keys.get(KEY_NAME);
  if (existing?.key) return existing.key;
  if (!create)
    throw new Error(
      "مفتاح محاولة الدفع المحفوظة غير متاح؛ لا تمسح التخزين المحلي.",
    );
  const candidate = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  // Crypto finishes first; a transaction selects one durable key across tabs.
  return offlineDb.transaction("rw", offlineDb.keys, async () => {
    const winner = await offlineDb.keys.get(KEY_NAME);
    if (winner?.key) return winner.key;
    await offlineDb.keys.add({ name: KEY_NAME, key: candidate });
    return candidate;
  });
}

async function decode<T>(
  key: string,
  raw: string,
): Promise<FinancialIntent<T>> {
  const stored: unknown = JSON.parse(raw);
  if (!stored || typeof stored !== "object")
    throw new Error("محاولة الدفع المحفوظة غير قابلة للقراءة.");
  const value = stored as { v?: unknown; iv?: unknown; data?: unknown };
  const bytes = (v: unknown): v is number[] =>
    Array.isArray(v) &&
    v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  if (
    value.v !== 1 ||
    !bytes(value.iv) ||
    value.iv.length !== 12 ||
    !bytes(value.data)
  )
    throw new Error("محاولة الدفع المحفوظة غير قابلة للقراءة.");
  const decoded = await decryptJsonWithKey<{
    storageKey: string;
    intent: FinancialIntent<T>;
  }>(
    {
      enc: true,
      v: 1,
      iv: new Uint8Array(value.iv),
      data: new Uint8Array(value.data),
    },
    await encryptionKey(false),
  );
  if (
    decoded.storageKey !== key ||
    !decoded.intent ||
    typeof decoded.intent.id !== "string" ||
    !decoded.intent.id ||
    !decoded.intent.payload ||
    !Number.isFinite(Date.parse(decoded.intent.createdAt))
  ) {
    throw new Error(
      "هوية محاولة الدفع المحفوظة غير مطابقة؛ راجع الإدارة دون مسحها.",
    );
  }
  return decoded.intent;
}

export async function loadFinancialIntent<T>(
  scope: FinancialIntentScope,
): Promise<FinancialIntent<T> | null> {
  const key = financialIntentScopeKey(scope);
  const row = await offlineDb.meta.get(key);
  return row ? decode<T>(key, row.value) : null;
}

/** Returns a prior unresolved command unchanged, including one saved by another tab. */
export async function reserveFinancialIntent<T>(
  scope: FinancialIntentScope,
  intent: FinancialIntent<T>,
): Promise<FinancialIntent<T>> {
  const key = financialIntentScopeKey(scope);
  if (
    !intent.id ||
    intent.id.length > 160 ||
    !intent.payload ||
    !Number.isFinite(Date.parse(intent.createdAt))
  )
    throw new Error("محاولة الدفع غير صالحة للحفظ.");
  const encrypted = await encryptJsonWithKey(
    { storageKey: key, intent },
    await encryptionKey(true),
  );
  const value = JSON.stringify({
    v: 1,
    iv: Array.from(encrypted.iv),
    data: Array.from(encrypted.data),
  });
  const saved = await offlineDb.transaction("rw", offlineDb.meta, async () => {
    const prior = await offlineDb.meta.get(key);
    if (prior) return prior.value;
    await offlineDb.meta.add({ key, value });
    return value;
  });
  return decode<T>(key, saved);
}

/** Removes only this completed recovery envelope; never clears an outbox or another command. */
export async function resolveFinancialIntent(
  scope: FinancialIntentScope,
  id: string,
): Promise<boolean> {
  const key = financialIntentScopeKey(scope);
  const row = await offlineDb.meta.get(key);
  if (!row) return true;
  const intent = await decode<unknown>(key, row.value);
  if (intent.id !== id) return false;
  return offlineDb.transaction("rw", offlineDb.meta, async () => {
    const current = await offlineDb.meta.get(key);
    if (!current) return true;
    if (current.value !== row.value) return false;
    await offlineDb.meta.delete(key);
    return true;
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (byte + 0x9e3779b9), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export async function inspectRawFinancialIntentDigest(
  scope: FinancialIntentScope,
): Promise<{ scopeKey: string; rawSha256: string }> {
  const scopeKey = financialIntentScopeKey(scope);
  const row = await offlineDb.meta.get(scopeKey);
  const rawSha256 = await sha256Hex(row?.value ?? scopeKey);
  return { scopeKey, rawSha256 };
}

/** Moves an unreadable/corrupted local envelope under an isolated non-matching prefix after server quarantine audit. */
export async function quarantineUnreadableFinancialIntent(
  scope: FinancialIntentScope,
): Promise<{ scopeKey: string; rawSha256: string }> {
  const scopeKey = financialIntentScopeKey(scope);
  const row = await offlineDb.meta.get(scopeKey);
  const rawSha256 = await sha256Hex(row?.value ?? scopeKey);
  const quarantineKey = `quarantined-financial-intent:v1:${Date.now()}:${scopeKey}`;
  await offlineDb.transaction("rw", offlineDb.meta, async () => {
    const current = await offlineDb.meta.get(scopeKey);
    if (current) {
      await offlineDb.meta.put({ key: quarantineKey, value: current.value });
      await offlineDb.meta.delete(scopeKey);
    }
  });
  return { scopeKey, rawSha256 };
}

function claimTokenStorageKey(intentId: number, intentItemId: number): string {
  return `digital-claim:v1:${intentId}:${intentItemId}`;
}

export function persistDigitalClaimToken(intentId: number, intentItemId: number, claimToken: string): void {
  try {
    globalThis.localStorage?.setItem(claimTokenStorageKey(intentId, intentItemId), claimToken);
  } catch {
    /* localStorage unavailable */
  }
}

export function readDigitalClaimToken(intentId: number, intentItemId: number): string | null {
  try {
    return globalThis.localStorage?.getItem(claimTokenStorageKey(intentId, intentItemId)) ?? null;
  } catch {
    return null;
  }
}

export function clearDigitalClaimToken(intentId: number, intentItemId: number): void {
  try {
    globalThis.localStorage?.removeItem(claimTokenStorageKey(intentId, intentItemId));
  } catch {
    /* localStorage unavailable */
  }
}

/** A response rejecting a fresh command differs from a lost response or a recovery rejection. */
export function isDefinitiveIntentRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { data?: { code?: unknown } }).data?.code;
  return (
    typeof code === "string" &&
    [
      "BAD_REQUEST",
      "FORBIDDEN",
      "UNAUTHORIZED",
      "NOT_FOUND",
      "CONFLICT",
      "PRECONDITION_FAILED",
      "TOO_MANY_REQUESTS",
    ].includes(code)
  );
}
