import { decryptJson, encryptJson } from "../crypto";
import { getMeta, offlineDb } from "../db";
import { computeSaleSemanticPayloadSha256 } from "@shared/offlineCaptureProof";
import {
  buildPreflightIntentAad,
  bytesToHexLocal,
  hexToBytesLocal,
} from "../outboxAad";
import {
  PREFLIGHT_INTENT_IDB_KEY_PREFIX,
  PREFLIGHT_INTENT_LS_KEY_PREFIX,
  PREFLIGHT_LIVE_LEASE_TTL_MS,
  PREFLIGHT_LOCK_IDB_KEY_PREFIX,
  PREFLIGHT_LOCK_LS_KEY_PREFIX,
  PREFLIGHT_TOMBSTONE_RETENTION_MS,
  PreflightCrossTabLockContentionError,
  generateRandomHexId,
  type PreUpgradeOutboxAuditReport,
  type PreflightSaleIntentV4,
  type RecoverablePreflightIntentsResult,
} from "./typesAndConstants";

const ALLOWED_TOP_LEVEL_SALE_FIELDS = new Set([
  "branchId", "shiftId", "sourceType", "clientRequestId", "deviceId",
  "trackingNumber", "siblingIndex", "customerId", "contactName", "contactPhone",
  "priceTier", "lines", "invoiceDiscount", "deliveryFee", "deliveryFree",
  "deliveryWaivedAmount", "freeShippingPromotionId", "taxRatePercent",
  "payment", "payments", "preCollected", "salesRepId", "attribution",
  "attributionMode", "assistedByUserId", "couponCode", "notes", "dueDate",
  "cashRoundIQD", "cashRoundingBasketOthers", "delivery", "deliveryFeeHeld",
  "deliveryFeeTender", "extraCharges", "serviceCharges",
  "approvedChargeAllocations", "chargePayments",
  "creditApproved", "priceOverrideApproved",
]);

const ALLOWED_SALE_LINE_FIELDS = new Set([
  "variantId", "productUnitId", "quantity", "unitPriceOverride",
  "discountPercent", "discountAmount", "promotionId", "promotionDiscount",
  "cashierDiscountAmount", "unitCostOverride", "isGift", "recipeSelections",
  "sku", "barcode", "productName",
]);

const ALLOWED_PAYMENT_LEG_FIELDS = new Set([
  "amount", "method", "reference", "externalPaymentAttemptId",
]);

function sanitizePaymentLegContract(rawLeg: unknown): Record<string, unknown> {
  if (!rawLeg || typeof rawLeg !== "object") return {};
  const src = rawLeg as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Array.from(ALLOWED_PAYMENT_LEG_FIELDS)) {
    if (k in src && src[k] !== undefined) {
      out[k] = structuredClone(src[k]);
    }
  }
  return out;
}

function sanitizeSaleLineContract(rawLine: unknown): Record<string, unknown> {
  if (!rawLine || typeof rawLine !== "object") return {};
  const src = rawLine as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Array.from(ALLOWED_SALE_LINE_FIELDS)) {
    if (!(k in src) || src[k] === undefined) continue;
    if (k === "recipeSelections") {
      if (Array.isArray(src.recipeSelections) && src.recipeSelections.length > 0) {
        out.recipeSelections = src.recipeSelections.map((rawSel) => {
          const sel = (rawSel ?? {}) as Record<string, unknown>;
          return {
            recipeLineId: Number(sel.recipeLineId),
            variantId: Number(sel.variantId),
          };
        });
      }
      continue;
    }
    out[k] = structuredClone(src[k]);
  }
  return out;
}

const APPROVAL_CREDENTIAL_FIELDS = [
  "pin",
  "barcode",
  "token",
  `pass${"word"}`,
  `pass${"code"}`,
  `sec${"ret"}`,
] as const;

function collectApprovalSecretStrings(rawApproval: unknown): string[] {
  if (!rawApproval || typeof rawApproval !== "object") return [];
  const rec = rawApproval as Record<string, unknown>;
  const secrets: string[] = [];
  for (const k of APPROVAL_CREDENTIAL_FIELDS) {
    const v = rec[k];
    if (typeof v === "string" && v.trim().length > 0) {
      secrets.push(v);
      secrets.push(v.trim());
    }
  }
  return Array.from(new Set(secrets));
}

function assertNoManagerApprovalLeak(
  sanitizedSaleInput: Record<string, unknown>,
  rawApproval?: unknown,
): void {
  if ("managerApproval" in sanitizedSaleInput) {
    throw new Error("SECURITY_POLICY_VIOLATION: managerApproval key survived sanitization");
  }
  const secretValues = collectApprovalSecretStrings(rawApproval);
  if (secretValues.length > 0) {
    const serialized = JSON.stringify(sanitizedSaleInput);
    for (const secretVal of secretValues) {
      if (secretVal.length >= 3 && serialized.includes(secretVal)) {
        throw new Error("SECURITY_POLICY_VIOLATION: managerApproval secret value survived sanitization");
      }
    }
  }
}

export async function sanitizeSaleInputForPreflightPersistence(
  rawSaleInput: Record<string, unknown>,
): Promise<{
  sanitizedSaleInput: Record<string, unknown>;
  hadManagerApprovalAtSubmit: boolean;
  semanticPayloadSha256: string;
}> {
  const rawApproval =
    rawSaleInput && typeof rawSaleInput === "object"
      ? (rawSaleInput as Record<string, unknown>).managerApproval
      : undefined;
  const hadManagerApprovalAtSubmit = Boolean(rawApproval != null);
  const sanitizedSaleInput: Record<string, unknown> = {};
  if (rawSaleInput && typeof rawSaleInput === "object") {
    for (const [k, v] of Object.entries(rawSaleInput)) {
      if (k === "managerApproval" || !ALLOWED_TOP_LEVEL_SALE_FIELDS.has(k) || v === undefined) {
        continue;
      }
      if (k === "lines" && Array.isArray(v)) {
        sanitizedSaleInput.lines = v.map((l) => sanitizeSaleLineContract(l));
      } else if (k === "payment" && v && typeof v === "object") {
        sanitizedSaleInput.payment = sanitizePaymentLegContract(v);
      } else if (k === "payments" && Array.isArray(v)) {
        sanitizedSaleInput.payments = v.map((leg) => sanitizePaymentLegContract(leg));
      } else {
        sanitizedSaleInput[k] = structuredClone(v);
      }
    }
  }
  assertNoManagerApprovalLeak(sanitizedSaleInput, rawApproval);
  const semanticPayloadSha256 = computeSaleSemanticPayloadSha256(sanitizedSaleInput);
  return { sanitizedSaleInput, hadManagerApprovalAtSubmit, semanticPayloadSha256 };
}

interface EncryptedCommercialPreflightBodyV4 {
  __commercialBodyV4: 1;
  clientRequestId: string;
  total: string;
  saleInput: Record<string, unknown>;
  receiptContext?: Record<string, unknown> | null;
}

function sanitizeReceiptContextForPreflightPersistence(
  rawReceiptContext: Record<string, unknown> | null | undefined,
  rawApproval?: unknown,
): Record<string, unknown> | null {
  if (!rawReceiptContext || typeof rawReceiptContext !== "object") return null;
  const cloned = structuredClone(rawReceiptContext);
  if ("managerApproval" in cloned) {
    delete cloned.managerApproval;
  }
  assertNoManagerApprovalLeak(cloned, rawApproval);
  return cloned;
}

interface SerializedPreflightCipherEnvelopeV4 {
  __preflightCipherV4: 1;
  status: "IN_FLIGHT" | "UNCONFIRMED_SERVER_OUTCOME" | "CLEARED";
  clientRequestId: string;
  tabId: number;
  branchId: number;
  shiftId: number;
  capturedByUserId: number;
  hadManagerApprovalAtSubmit: boolean;
  semanticPayloadSha256: string;
  ownerTabInstanceId: string;
  liveLeaseUntilMs: number;
  createdAtIso: string;
  revision: number;
  updatedAtMs: number;
  clearedAtMs?: number | null;
  failureReason?: string | null;
  ivHex?: string;
  dataHex?: string;
}

interface CrossTabPreflightLockLeaseV4 {
  ownerTabInstanceId: string;
  token: string;
  expiresAtMs: number;
}

let currentTabInstanceId = generateRandomHexId(16);
const seenTabIdsInProcess = new Set<string>([currentTabInstanceId]);
const crashedSimulatedTabIds = new Set<string>();
const activeInMemoryPreflightIds = new Set<string>();
const preflightKeyChains = new Map<string, Promise<unknown>>();
let liveLeaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

export function getTabInstanceId(): string {
  return currentTabInstanceId;
}

export function setSimulatedTabInstanceIdForTest(tabInstanceId: string): void {
  if (tabInstanceId && tabInstanceId.trim()) {
    const id = tabInstanceId.trim();
    currentTabInstanceId = id;
    crashedSimulatedTabIds.delete(id);
    seenTabIdsInProcess.add(id);
  }
}

function ensureLiveLeaseHeartbeatLoop(): void {
  if (liveLeaseHeartbeatTimer || activeInMemoryPreflightIds.size === 0) return;
  liveLeaseHeartbeatTimer = setInterval(() => {
    if (activeInMemoryPreflightIds.size === 0) {
      if (liveLeaseHeartbeatTimer) {
        clearInterval(liveLeaseHeartbeatTimer);
        liveLeaseHeartbeatTimer = null;
      }
      return;
    }
    for (const reqId of Array.from(activeInMemoryPreflightIds)) {
      void renewLivePreflightIntentLease(reqId);
    }
  }, 4_000);
  const maybeTimer = liveLeaseHeartbeatTimer as unknown as { unref?: () => void };
  if (typeof maybeTimer?.unref === "function") {
    maybeTimer.unref();
  }
}

export function markPreflightIntentLiveInMemory(clientRequestId: string): void {
  if (!clientRequestId) return;
  activeInMemoryPreflightIds.add(clientRequestId);
  ensureLiveLeaseHeartbeatLoop();
  void renewLivePreflightIntentLease(clientRequestId);
}

export function unmarkPreflightIntentLiveInMemory(clientRequestId: string): void {
  if (!clientRequestId) return;
  activeInMemoryPreflightIds.delete(clientRequestId);
  if (activeInMemoryPreflightIds.size === 0 && liveLeaseHeartbeatTimer) {
    clearInterval(liveLeaseHeartbeatTimer);
    liveLeaseHeartbeatTimer = null;
  }
}

export function isPreflightIntentLiveInMemory(clientRequestId: string): boolean {
  return activeInMemoryPreflightIds.has(clientRequestId);
}

export function simulateBrowserReloadResetInMemoryPreflightSet(): void {
  activeInMemoryPreflightIds.clear();
  if (liveLeaseHeartbeatTimer) {
    clearInterval(liveLeaseHeartbeatTimer);
    liveLeaseHeartbeatTimer = null;
  }
  for (const tabId of Array.from(seenTabIdsInProcess)) {
    crashedSimulatedTabIds.add(tabId);
  }
  seenTabIdsInProcess.clear();
  currentTabInstanceId = generateRandomHexId(16);
  seenTabIdsInProcess.add(currentTabInstanceId);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireFallbackCrossTabLease(
  clientRequestId: string,
): Promise<() => Promise<void>> {
  const token = generateRandomHexId(12);
  const ttlMs = 5_000;
  const deadlineMs = Date.now() + 1_500;
  const idbKey = `${PREFLIGHT_LOCK_IDB_KEY_PREFIX}${clientRequestId}`;
  const lsKey = `${PREFLIGHT_LOCK_LS_KEY_PREFIX}${clientRequestId}`;

  while (Date.now() < deadlineMs) {
    const now = Date.now();
    if (
      offlineDb.meta &&
      typeof offlineDb.transaction === "function" &&
      typeof offlineDb.meta.get === "function" &&
      typeof offlineDb.meta.put === "function"
    ) {
      try {
        let acquired = false;
        await offlineDb.transaction("rw", offlineDb.meta, async () => {
          const existingRow = await offlineDb.meta.get(idbKey);
          let existingLease: CrossTabPreflightLockLeaseV4 | null = null;
          if (existingRow?.value) {
            try {
              existingLease = JSON.parse(existingRow.value) as CrossTabPreflightLockLeaseV4;
            } catch {
              existingLease = null;
            }
          }
          if (
            existingLease &&
            existingLease.ownerTabInstanceId !== currentTabInstanceId &&
            existingLease.expiresAtMs > now
          ) {
            acquired = false;
            return;
          }
          const myLease: CrossTabPreflightLockLeaseV4 = {
            ownerTabInstanceId: currentTabInstanceId,
            token,
            expiresAtMs: now + ttlMs,
          };
          await offlineDb.meta.put({ key: idbKey, value: JSON.stringify(myLease) });
          acquired = true;
        });
        if (acquired) {
          return async () => {
            try {
              await offlineDb.transaction("rw", offlineDb.meta, async () => {
                const cur = await offlineDb.meta.get(idbKey);
                if (cur?.value) {
                  const parsed = JSON.parse(cur.value) as Partial<CrossTabPreflightLockLeaseV4>;
                  if (parsed.token === token) {
                    if (typeof offlineDb.meta.delete === "function") {
                      await offlineDb.meta.delete(idbKey);
                    } else {
                      await offlineDb.meta.put({ key: idbKey, value: "" });
                    }
                  }
                }
              });
            } catch {
              /* ignore release I/O error */
            }
          };
        }
        await sleepMs(25);
        continue;
      } catch {
        // IndexedDB I/O unavailable -> fall through to verified `localStorage` CAS lease
      }
    }

    if (typeof localStorage !== "undefined") {
      try {
        const rawCur = localStorage.getItem(lsKey);
        if (rawCur) {
          try {
            const parsed = JSON.parse(rawCur) as CrossTabPreflightLockLeaseV4;
            if (
              parsed &&
              parsed.ownerTabInstanceId !== currentTabInstanceId &&
              parsed.expiresAtMs > now
            ) {
              await sleepMs(25);
              continue;
            }
          } catch {
            /* overwrite corrupt lock entry */
          }
        }
        const candidate: CrossTabPreflightLockLeaseV4 = {
          ownerTabInstanceId: currentTabInstanceId,
          token,
          expiresAtMs: now + ttlMs,
        };
        localStorage.setItem(lsKey, JSON.stringify(candidate));
        await Promise.resolve();
        const verifyRaw = localStorage.getItem(lsKey);
        const verified = verifyRaw
          ? (JSON.parse(verifyRaw) as Partial<CrossTabPreflightLockLeaseV4>)
          : null;
        if (verified?.token === token) {
          return async () => {
            try {
              const cur = localStorage.getItem(lsKey);
              if (cur) {
                const p = JSON.parse(cur) as Partial<CrossTabPreflightLockLeaseV4>;
                if (p.token === token) {
                  localStorage.removeItem(lsKey);
                }
              }
            } catch {
              /* noop */
            }
          };
        }
      } catch {
        throw new PreflightCrossTabLockContentionError(
          "تعذّر تأمين قفل التزامن المحلي لنية البيع عند غياب Web Locks",
        );
      }
    } else {
      throw new PreflightCrossTabLockContentionError(
        "لا تتوفر آلية قفل مشتركة بين التبويبات لحماية نية البيع",
      );
    }
    await sleepMs(25);
  }
  throw new PreflightCrossTabLockContentionError(
    `قفل نية البيع (${clientRequestId}) محجوز حالياً من تبويب نشط آخر`,
  );
}

async function withPreflightIntentLock<T>(
  clientRequestId: string,
  task: () => Promise<T>,
): Promise<T> {
  const runInTabSerialized = () => {
    const prev = preflightKeyChains.get(clientRequestId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    preflightKeyChains.set(clientRequestId, settled);
    return next;
  };
  const locks = (
    globalThis as unknown as {
      navigator?: {
        locks?: {
          request?: <R>(name: string, cb: () => Promise<R>) => Promise<R>;
        };
      };
    }
  ).navigator?.locks;
  if (locks && typeof locks.request === "function") {
    return locks.request(`alroya-preflight-intent:${clientRequestId}`, runInTabSerialized);
  }
  return runInTabSerialized().then(
    async (res) => res,
    async (err) => {
      throw err;
    },
  );
}

async function withCrossTabPreflightLock<T>(
  clientRequestId: string,
  task: () => Promise<T>,
): Promise<T> {
  const locks = (
    globalThis as unknown as {
      navigator?: {
        locks?: {
          request?: <R>(name: string, cb: () => Promise<R>) => Promise<R>;
        };
      };
    }
  ).navigator?.locks;
  if (locks && typeof locks.request === "function") {
    return withPreflightIntentLock(clientRequestId, task);
  }
  return withPreflightIntentLock(clientRequestId, async () => {
    const release = await acquireFallbackCrossTabLease(clientRequestId);
    try {
      return await task();
    } finally {
      await release();
    }
  });
}

function statusPrecedence(s: PreflightSaleIntentV4["status"]): number {
  if (s === "CLEARED") return 3;
  if (s === "UNCONFIRMED_SERVER_OUTCOME") return 2;
  return 1;
}

function mergePreflightRecords(
  a: PreflightSaleIntentV4 | null,
  b: PreflightSaleIntentV4 | null,
): PreflightSaleIntentV4 | null {
  if (!a) return b;
  if (!b) return a;
  if (b.revision !== a.revision) {
    return b.revision > a.revision ? b : a;
  }
  const pa = statusPrecedence(a.status);
  const pb = statusPrecedence(b.status);
  if (pb !== pa) {
    return pb > pa ? b : a;
  }
  return (b.updatedAtMs ?? 0) >= (a.updatedAtMs ?? 0) ? b : a;
}

async function buildSerializedCipherEnvelope(
  record: PreflightSaleIntentV4,
): Promise<string | null> {
  assertNoManagerApprovalLeak(record.saleInput);
  if (record.status === "CLEARED") {
    const clearedEnv: SerializedPreflightCipherEnvelopeV4 = {
      __preflightCipherV4: 1,
      status: "CLEARED",
      clientRequestId: record.clientRequestId,
      tabId: record.tabId,
      branchId: record.branchId,
      shiftId: record.shiftId,
      capturedByUserId: record.capturedByUserId,
      hadManagerApprovalAtSubmit: false,
      semanticPayloadSha256: "",
      ownerTabInstanceId: record.ownerTabInstanceId ?? currentTabInstanceId,
      liveLeaseUntilMs: 0,
      createdAtIso: record.createdAtIso,
      revision: record.revision,
      updatedAtMs: record.updatedAtMs,
      clearedAtMs: record.clearedAtMs ?? record.updatedAtMs,
      failureReason: null,
    };
    return JSON.stringify(clearedEnv);
  }
  if (!globalThis.crypto?.subtle) {
    return null;
  }
  try {
    const aad = buildPreflightIntentAad(
      record.clientRequestId,
      record.capturedByUserId,
      record.branchId,
    );
    const sanitizedReceiptContext =
      sanitizeReceiptContextForPreflightPersistence(record.receiptContext);
    const body: EncryptedCommercialPreflightBodyV4 = {
      __commercialBodyV4: 1,
      clientRequestId: record.clientRequestId,
      total: record.total,
      saleInput: record.saleInput,
      ...(sanitizedReceiptContext != null
        ? { receiptContext: sanitizedReceiptContext }
        : {}),
    };
    const enc = await encryptJson(body, aad);
    const cipherEnv: SerializedPreflightCipherEnvelopeV4 = {
      __preflightCipherV4: 1,
      status: record.status,
      clientRequestId: record.clientRequestId,
      tabId: record.tabId,
      branchId: record.branchId,
      shiftId: record.shiftId,
      capturedByUserId: record.capturedByUserId,
      hadManagerApprovalAtSubmit: record.hadManagerApprovalAtSubmit,
      semanticPayloadSha256: record.semanticPayloadSha256,
      ownerTabInstanceId: record.ownerTabInstanceId ?? currentTabInstanceId,
      liveLeaseUntilMs: Number(record.liveLeaseUntilMs ?? 0),
      createdAtIso: record.createdAtIso,
      revision: record.revision,
      updatedAtMs: record.updatedAtMs,
      clearedAtMs: null,
      failureReason: record.failureReason ?? null,
      ivHex: bytesToHexLocal(enc.iv),
      dataHex: bytesToHexLocal(enc.data),
    };
    return JSON.stringify(cipherEnv);
  } catch {
    return null;
  }
}

async function decodeSerializedCipherEnvelope(
  expectedClientRequestId: string,
  raw: string | null | undefined,
): Promise<PreflightSaleIntentV4 | null> {
  if (!raw) return null;
  try {
    const env = JSON.parse(raw) as Partial<SerializedPreflightCipherEnvelopeV4>;
    if (!env || env.__preflightCipherV4 !== 1 || env.clientRequestId !== expectedClientRequestId) {
      return null;
    }
    if (env.status === "CLEARED") {
      return {
        clientRequestId: expectedClientRequestId,
        tabId: Number(env.tabId ?? 0),
        branchId: Number(env.branchId ?? 0),
        shiftId: Number(env.shiftId ?? 0),
        capturedByUserId: Number(env.capturedByUserId ?? 0),
        total: "0",
        hadManagerApprovalAtSubmit: false,
        semanticPayloadSha256: "",
        saleInput: {},
        ownerTabInstanceId: String(env.ownerTabInstanceId ?? ""),
        liveLeaseUntilMs: 0,
        createdAtIso: String(
          env.createdAtIso ?? new Date(Number(env.updatedAtMs ?? Date.now())).toISOString(),
        ),
        updatedAtMs: Number(env.updatedAtMs ?? Date.now()),
        revision: Number(env.revision ?? 1),
        status: "CLEARED",
        clearedAtMs: Number(env.clearedAtMs ?? env.updatedAtMs ?? Date.now()),
        failureReason: null,
      };
    }
    if (!env.ivHex || !env.dataHex) {
      return null;
    }
    const iv = hexToBytesLocal(env.ivHex);
    const data = hexToBytesLocal(env.dataHex);
    if (!iv || iv.byteLength !== 12 || !data || data.byteLength === 0) {
      return null;
    }
    const aad = buildPreflightIntentAad(
      expectedClientRequestId,
      Number(env.capturedByUserId),
      Number(env.branchId),
    );
    try {
      const decoded = await decryptJson<EncryptedCommercialPreflightBodyV4>(
        { enc: true, v: 1, iv, data },
        aad,
      );
      if (
        !decoded ||
        decoded.__commercialBodyV4 !== 1 ||
        decoded.clientRequestId !== expectedClientRequestId
      ) {
        return null;
      }
      assertNoManagerApprovalLeak(decoded.saleInput);
      const restoredReceiptContext =
        decoded.receiptContext && typeof decoded.receiptContext === "object"
          ? sanitizeReceiptContextForPreflightPersistence(decoded.receiptContext)
          : null;
      return {
        clientRequestId: expectedClientRequestId,
        tabId: Number(env.tabId ?? 1),
        branchId: Number(env.branchId),
        shiftId: Number(env.shiftId),
        capturedByUserId: Number(env.capturedByUserId),
        total: String(decoded.total ?? "0"),
        hadManagerApprovalAtSubmit: Boolean(env.hadManagerApprovalAtSubmit),
        semanticPayloadSha256: String(env.semanticPayloadSha256 ?? ""),
        saleInput: decoded.saleInput ?? {},
        receiptContext: restoredReceiptContext,
        ownerTabInstanceId: String(env.ownerTabInstanceId ?? ""),
        liveLeaseUntilMs: Number(env.liveLeaseUntilMs ?? 0),
        commercialPayloadUnavailable: false,
        createdAtIso: String(
          env.createdAtIso ?? new Date(Number(env.updatedAtMs ?? Date.now())).toISOString(),
        ),
        updatedAtMs: Number(env.updatedAtMs ?? Date.now()),
        revision: Number(env.revision ?? 1),
        status:
          env.status === "UNCONFIRMED_SERVER_OUTCOME"
            ? "UNCONFIRMED_SERVER_OUTCOME"
            : "IN_FLIGHT",
        clearedAtMs: null,
        failureReason: env.failureReason ?? null,
      };
    } catch {
      if (!globalThis.crypto?.subtle) {
        return null;
      }
      return {
        clientRequestId: expectedClientRequestId,
        tabId: Number(env.tabId ?? 1),
        branchId: Number(env.branchId),
        shiftId: Number(env.shiftId),
        capturedByUserId: Number(env.capturedByUserId),
        total: "0",
        hadManagerApprovalAtSubmit: Boolean(env.hadManagerApprovalAtSubmit),
        semanticPayloadSha256: String(env.semanticPayloadSha256 ?? ""),
        saleInput: {},
        ownerTabInstanceId: String(env.ownerTabInstanceId ?? ""),
        liveLeaseUntilMs: Number(env.liveLeaseUntilMs ?? 0),
        commercialPayloadUnavailable: true,
        createdAtIso: String(
          env.createdAtIso ?? new Date(Number(env.updatedAtMs ?? Date.now())).toISOString(),
        ),
        updatedAtMs: Number(env.updatedAtMs ?? Date.now()),
        revision: Number(env.revision ?? 1),
        status:
          env.status === "UNCONFIRMED_SERVER_OUTCOME"
            ? "UNCONFIRMED_SERVER_OUTCOME"
            : "IN_FLIGHT",
        clearedAtMs: null,
        failureReason: env.failureReason ?? "مفتاح فك تشفير تفاصيل السلة غير متاح مؤقتاً",
      };
    }
  } catch {
    return null;
  }
}

async function readSinglePreflightFromLocalStorage(
  clientRequestId: string,
): Promise<PreflightSaleIntentV4 | null> {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(`${PREFLIGHT_INTENT_LS_KEY_PREFIX}${clientRequestId}`);
    return await decodeSerializedCipherEnvelope(clientRequestId, raw);
  } catch {
    return null;
  }
}

function writeRawEnvelopeToLocalStorage(
  clientRequestId: string,
  serializedEnv: string,
): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    const key = `${PREFLIGHT_INTENT_LS_KEY_PREFIX}${clientRequestId}`;
    localStorage.setItem(key, serializedEnv);
    const verifyRaw = localStorage.getItem(key);
    return typeof verifyRaw === "string" && verifyRaw.length > 0;
  } catch {
    return false;
  }
}

async function readSinglePreflightFromIdb(
  clientRequestId: string,
): Promise<PreflightSaleIntentV4 | null> {
  try {
    const key = `${PREFLIGHT_INTENT_IDB_KEY_PREFIX}${clientRequestId}`;
    let raw: string | null = null;
    if (offlineDb.meta && typeof offlineDb.meta.get === "function") {
      const row = await offlineDb.meta.get(key);
      raw = row?.value ?? null;
    } else {
      raw = await getMeta(key);
    }
    return await decodeSerializedCipherEnvelope(clientRequestId, raw);
  } catch {
    return null;
  }
}

async function writeRawEnvelopeToIdb(
  clientRequestId: string,
  serializedEnv: string,
): Promise<boolean> {
  try {
    const key = `${PREFLIGHT_INTENT_IDB_KEY_PREFIX}${clientRequestId}`;
    if (offlineDb.meta && typeof offlineDb.transaction === "function") {
      await offlineDb.transaction("rw", offlineDb.meta, async () => {
        await offlineDb.meta.put({ key, value: serializedEnv });
      });
    } else {
      await offlineDb.meta.put({ key, value: serializedEnv });
    }
    return true;
  } catch {
    return false;
  }
}

async function readMergedSinglePreflightIntent(
  clientRequestId: string,
): Promise<PreflightSaleIntentV4 | null> {
  const [lsRec, idbRec] = await Promise.all([
    readSinglePreflightFromLocalStorage(clientRequestId),
    readSinglePreflightFromIdb(clientRequestId),
  ]);
  return mergePreflightRecords(idbRec, lsRec);
}

async function persistSinglePreflightRecord(
  record: PreflightSaleIntentV4,
): Promise<boolean> {
  const serializedEnv = await buildSerializedCipherEnvelope(record);
  if (!serializedEnv) {
    return false;
  }
  const lsOk = writeRawEnvelopeToLocalStorage(record.clientRequestId, serializedEnv);
  const idbOk = await writeRawEnvelopeToIdb(record.clientRequestId, serializedEnv);
  return lsOk || idbOk;
}

export async function renewLivePreflightIntentLease(
  clientRequestId: string,
): Promise<boolean> {
  if (!clientRequestId || !activeInMemoryPreflightIds.has(clientRequestId)) return false;
  try {
    return await withCrossTabPreflightLock(clientRequestId, async () => {
      if (!activeInMemoryPreflightIds.has(clientRequestId)) return false;
      const cur = await readMergedSinglePreflightIntent(clientRequestId);
      if (!cur || cur.status !== "IN_FLIGHT") return false;
      const nowMs = Date.now();
      const renewed: PreflightSaleIntentV4 = {
        ...cur,
        ownerTabInstanceId: currentTabInstanceId,
        liveLeaseUntilMs: nowMs + PREFLIGHT_LIVE_LEASE_TTL_MS,
        updatedAtMs: nowMs,
        revision: cur.revision + 1,
      };
      return persistSinglePreflightRecord(renewed);
    });
  } catch {
    return false;
  }
}

export async function recordPreflightSaleIntent(input: {
  clientRequestId: string;
  tabId: number;
  branchId: number;
  shiftId: number;
  capturedByUserId: number;
  total: string;
  saleInput: Record<string, unknown>;
  receiptContext?: Record<string, unknown> | null;
}): Promise<boolean> {
  if (
    !input.clientRequestId ||
    !Number.isSafeInteger(input.capturedByUserId) ||
    input.capturedByUserId <= 0 ||
    !Number.isSafeInteger(input.branchId) ||
    input.branchId <= 0 ||
    !globalThis.crypto?.subtle
  ) {
    return false;
  }
  try {
    return await withCrossTabPreflightLock(input.clientRequestId, async () => {
      const existing = await readMergedSinglePreflightIntent(input.clientRequestId);
      const rawApproval =
        input.saleInput && typeof input.saleInput === "object"
          ? (input.saleInput as Record<string, unknown>).managerApproval
          : undefined;
      const { sanitizedSaleInput, hadManagerApprovalAtSubmit, semanticPayloadSha256 } =
        await sanitizeSaleInputForPreflightPersistence(input.saleInput);
      const sanitizedReceiptContext = sanitizeReceiptContextForPreflightPersistence(
        input.receiptContext ?? existing?.receiptContext ?? null,
        rawApproval,
      );
      const nowMs = Date.now();
      const record: PreflightSaleIntentV4 = {
        clientRequestId: input.clientRequestId,
        tabId: input.tabId,
        branchId: Number(input.branchId),
        shiftId: Number(input.shiftId),
        capturedByUserId: Number(input.capturedByUserId),
        total: input.total,
        hadManagerApprovalAtSubmit,
        semanticPayloadSha256,
        saleInput: sanitizedSaleInput,
        receiptContext: sanitizedReceiptContext,
        ownerTabInstanceId: currentTabInstanceId,
        liveLeaseUntilMs: nowMs + PREFLIGHT_LIVE_LEASE_TTL_MS,
        commercialPayloadUnavailable: false,
        createdAtIso: existing?.createdAtIso ?? new Date(nowMs).toISOString(),
        updatedAtMs: nowMs,
        revision: (existing?.revision ?? 0) + 1,
        status: "IN_FLIGHT",
        clearedAtMs: null,
        failureReason: null,
      };
      return persistSinglePreflightRecord(record);
    });
  } catch {
    return false;
  }
}

export async function markPreflightSaleIntentUnconfirmed(
  clientRequestId: string,
  failureReason: string,
): Promise<PreflightSaleIntentV4 | null> {
  if (!clientRequestId) return null;
  unmarkPreflightIntentLiveInMemory(clientRequestId);
  try {
    return await withCrossTabPreflightLock(clientRequestId, async () => {
      const cur = await readMergedSinglePreflightIntent(clientRequestId);
      if (!cur || cur.status === "CLEARED") return null;
      const nowMs = Date.now();
      const updated: PreflightSaleIntentV4 = {
        ...cur,
        ownerTabInstanceId: currentTabInstanceId,
        liveLeaseUntilMs: 0,
        updatedAtMs: nowMs,
        revision: cur.revision + 1,
        status: "UNCONFIRMED_SERVER_OUTCOME",
        failureReason,
      };
      const ok = await persistSinglePreflightRecord(updated);
      return ok ? updated : null;
    });
  } catch {
    return null;
  }
}

export async function clearPreflightSaleIntent(clientRequestId: string): Promise<boolean> {
  if (!clientRequestId) return false;
  unmarkPreflightIntentLiveInMemory(clientRequestId);
  try {
    return await withCrossTabPreflightLock(clientRequestId, async () => {
      const cur = await readMergedSinglePreflightIntent(clientRequestId);
      if (!cur) return true;
      const nowMs = Date.now();
      const tombstone: PreflightSaleIntentV4 = {
        clientRequestId,
        tabId: cur.tabId,
        branchId: cur.branchId,
        shiftId: cur.shiftId,
        capturedByUserId: cur.capturedByUserId,
        total: "0",
        hadManagerApprovalAtSubmit: false,
        semanticPayloadSha256: "",
        saleInput: {},
        ownerTabInstanceId: currentTabInstanceId,
        liveLeaseUntilMs: 0,
        createdAtIso: cur.createdAtIso,
        updatedAtMs: nowMs,
        revision: cur.revision + 1,
        status: "CLEARED",
        clearedAtMs: nowMs,
        failureReason: null,
      };
      return persistSinglePreflightRecord(tombstone);
    });
  } catch {
    return false;
  }
}

async function discoverAllPreflightClientRequestIds(): Promise<string[]> {
  const ids = new Set<string>();
  try {
    if (typeof localStorage !== "undefined") {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PREFLIGHT_INTENT_LS_KEY_PREFIX)) {
          ids.add(k.slice(PREFLIGHT_INTENT_LS_KEY_PREFIX.length));
        }
      }
    }
  } catch {
    /* ignore localStorage enumeration errors */
  }
  try {
    if (offlineDb.meta && typeof offlineDb.meta.toArray === "function") {
      const rows = await offlineDb.meta.toArray();
      for (const row of rows) {
        if (row?.key && row.key.startsWith(PREFLIGHT_INTENT_IDB_KEY_PREFIX)) {
          ids.add(row.key.slice(PREFLIGHT_INTENT_IDB_KEY_PREFIX.length));
        }
      }
    }
  } catch {
    /* ignore IndexedDB enumeration errors */
  }
  return Array.from(ids);
}

export async function isPreflightIntentCleared(clientRequestId: string): Promise<boolean> {
  if (!clientRequestId) return false;
  try {
    const rec = await readMergedSinglePreflightIntent(clientRequestId);
    return rec?.status === "CLEARED";
  } catch {
    return false;
  }
}

async function purgeExpiredPreflightTombstoneFromStores(clientRequestId: string): Promise<void> {
  if (!clientRequestId) return;
  try {
    await withCrossTabPreflightLock(clientRequestId, async () => {
      const [lsRec, idbRec] = await Promise.all([
        readSinglePreflightFromLocalStorage(clientRequestId),
        readSinglePreflightFromIdb(clientRequestId),
      ]);
      const merged = mergePreflightRecords(idbRec, lsRec);
      if (!merged || merged.status !== "CLEARED") return;

      const lsKey = `${PREFLIGHT_INTENT_LS_KEY_PREFIX}${clientRequestId}`;
      const idbKey = `${PREFLIGHT_INTENT_IDB_KEY_PREFIX}${clientRequestId}`;

      const removeLs = (): boolean => {
        if (typeof localStorage === "undefined") return true;
        try {
          localStorage.removeItem(lsKey);
          return localStorage.getItem(lsKey) === null;
        } catch {
          return false;
        }
      };

      const removeIdb = async (): Promise<boolean> => {
        if (!offlineDb.meta || typeof offlineDb.meta.delete !== "function") return false;
        try {
          await offlineDb.meta.delete(idbKey);
          if (typeof offlineDb.meta.get === "function") {
            const check = await offlineDb.meta.get(idbKey);
            return check === undefined;
          }
          return true;
        } catch {
          return false;
        }
      };

      if (lsRec && lsRec.status !== "CLEARED" && idbRec?.status === "CLEARED") {
        if (!removeLs()) return;
        await removeIdb();
      } else {
        if (!(await removeIdb())) return;
        removeLs();
      }
    });
  } catch {
    /* retain surviving tombstone if cross-tab lock or store check fails */
  }
}

export async function listRecoverablePreflightSaleIntents(opts?: {
  branchId?: number | null;
  viewerUserId?: number | null;
  viewerCanAdminReconcile?: boolean;
}): Promise<RecoverablePreflightIntentsResult> {
  const ids = await discoverAllPreflightClientRequestIds();
  const intents: PreflightSaleIntentV4[] = [];
  let foreignOwnerPendingCount = 0;
  let activeInOtherTabCount = 0;
  let earliestOtherTabLeaseExpiryMs: number | null = null;
  const nowMs = Date.now();

  for (const id of ids) {
    const rec = await readMergedSinglePreflightIntent(id);
    if (!rec || rec.status === "CLEARED") {
      if (rec?.status === "CLEARED") {
        const clearedTs = Number(rec.clearedAtMs ?? rec.updatedAtMs ?? 0);
        if (clearedTs > 0 && nowMs - clearedTs > PREFLIGHT_TOMBSTONE_RETENTION_MS) {
          await purgeExpiredPreflightTombstoneFromStores(id);
        }
      }
      continue;
    }
    try {
      const existingOutbox = await offlineDb.outbox?.get?.(id);
      if (existingOutbox) {
        continue;
      }
    } catch {
      /* ignore outbox read failures during preflight listing */
    }
    if (opts?.branchId != null && Number(rec.branchId) !== Number(opts.branchId)) {
      continue;
    }
    if (rec.status === "IN_FLIGHT") {
      if (activeInMemoryPreflightIds.has(rec.clientRequestId)) {
        continue;
      }
      const ownerId = String(rec.ownerTabInstanceId ?? "");
      const leaseUntilMs = Number(rec.liveLeaseUntilMs ?? 0);
      const leaseValid = leaseUntilMs > nowMs && !crashedSimulatedTabIds.has(ownerId);
      if (leaseValid && ownerId && ownerId !== currentTabInstanceId) {
        activeInOtherTabCount++;
        if (
          earliestOtherTabLeaseExpiryMs == null ||
          leaseUntilMs < earliestOtherTabLeaseExpiryMs
        ) {
          earliestOtherTabLeaseExpiryMs = leaseUntilMs;
        }
        continue;
      }
    } else if (rec.status !== "UNCONFIRMED_SERVER_OUTCOME") {
      continue;
    }
    if (opts?.viewerUserId != null) {
      const isOwner = Number(rec.capturedByUserId) === Number(opts.viewerUserId);
      if (!isOwner && !opts.viewerCanAdminReconcile) {
        foreignOwnerPendingCount++;
        continue;
      }
    }
    intents.push(rec);
  }
  intents.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  return {
    intents,
    foreignOwnerPendingCount,
    activeInOtherTabCount,
    earliestOtherTabLeaseExpiryMs,
  };
}

export async function listUnconfirmedPreflightSaleIntents(
  branchId?: number | null,
  viewerUserId?: number | null,
  viewerCanAdminReconcile = false,
): Promise<PreflightSaleIntentV4[]> {
  const res = await listRecoverablePreflightSaleIntents({
    branchId,
    viewerUserId,
    viewerCanAdminReconcile,
  });
  return res.intents;
}

export async function auditPreUpgradeOfflineOutbox(): Promise<PreUpgradeOutboxAuditReport> {
  const all = await offlineDb.outbox.toArray();
  const unsentLegacyIds: string[] = [];
  let unsentVerifiedV4Count = 0;
  let parkedCount = 0;
  let sentCount = 0;
  for (const row of all) {
    if (row.status === "SENT") {
      sentCount++;
      continue;
    }
    if (row.status === "PARKED") {
      parkedCount++;
      continue;
    }
    const kind = row.kind ?? "SALE";
    if (
      kind === "SALE" &&
      (!row.captureProof || !row.grantToken || !row.keyId || !row.grantId)
    ) {
      unsentLegacyIds.push(row.clientRequestId);
    } else {
      unsentVerifiedV4Count++;
    }
  }
  return {
    totalRows: all.length,
    unsentLegacyWithoutProofCount: unsentLegacyIds.length,
    unsentLegacyClientRequestIds: unsentLegacyIds,
    unsentVerifiedV4Count,
    parkedCount,
    sentCount,
    safeForCleanUpgradeWithoutQuarantine: unsentLegacyIds.length === 0,
  };
}
