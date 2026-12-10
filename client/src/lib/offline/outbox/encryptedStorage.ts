import { D } from "../../money";
import { getLastSyncAt } from "../catalogSync";
import {
  decryptJson,
  encryptJson,
  isEncryptedEnvelope,
  isLegacyZeroIvEnvelope,
} from "../crypto";
import {
  getMeta,
  offlineDb,
  setMeta,
  type OfflineOutboxItem,
  type OfflineOutboxKind,
} from "../db";
import { getOfflineProfile, resolveOfflinePermSnapshot } from "../pinLock";
import { computeOfflineCaptureProofHex } from "@shared/offlineCaptureProof";
import { buildOutboxItemAad } from "../outboxAad";
import {
  PERM_DENIED_OFFLINE_MESSAGE,
  resolveShiftCaptureGrantForCapture,
} from "./captureGrants";
import { clearPreflightSaleIntent } from "./preflightIntents";
import {
  DEVICE_CODE_BYTES,
  DEVICE_CODE_KEY,
  LEGACY_DEVICE_CODE_META_KEY,
  LEGACY_SHORT_HEX_DEVICE_RE,
  OFFLINE_QUEUE_CAP_IQD,
  OFFLINE_SALE_FLAG_KEY,
  OfflineCounterCorruptError,
  OfflineIdentityTamperError,
  RECEIPT_SEQ_KEY,
  UPGRADED_DEVICE_CODE_RE,
  VALID_STORED_SEQ_RE,
  isCatalogFresh,
  notifyOutboxChanged,
  unresolvedIncomingTotal,
  validatedTotal,
  type CaptureGrantCheckContext,
  type OfflinePayload,
  type OfflineReturnPayload,
  type OfflineSalePayload,
} from "./typesAndConstants";

export async function isOfflineSaleEnabled(): Promise<boolean> {
  return (await getMeta(OFFLINE_SALE_FLAG_KEY)) !== "0";
}

export async function setOfflineSaleEnabled(enabled: boolean): Promise<void> {
  await setMeta(OFFLINE_SALE_FLAG_KEY, enabled ? "1" : "0");
  notifyOutboxChanged();
}

function generateRandomHexBytes(byteCount: number): string {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new OfflineCounterCorruptError(
      "OFFLINE_CSPRNG_UNAVAILABLE: WebCrypto getRandomValues is required to generate deviceCode",
    );
  }
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function generateHighEntropyDeviceCode(): string {
  return generateRandomHexBytes(DEVICE_CODE_BYTES);
}

let inProcessReceiptSeqChain: Promise<unknown> = Promise.resolve();

async function withReceiptSequenceLock<T>(task: () => Promise<T>): Promise<T> {
  const runSerialized = () => {
    const next = inProcessReceiptSeqChain.then(task, task);
    inProcessReceiptSeqChain = next.then(
      () => undefined,
      () => undefined,
    );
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
    return locks.request("alroya-offline-receipt-seq", runSerialized);
  }
  return runSerialized();
}

async function resolveOrMigrateDeviceCodeInMetaStore(): Promise<string> {
  if (offlineDb.meta && typeof offlineDb.meta.get === "function") {
    const existingRow = await offlineDb.meta.get(DEVICE_CODE_KEY);
    if (existingRow === undefined) {
      const fresh = generateHighEntropyDeviceCode();
      await offlineDb.meta.put({ key: DEVICE_CODE_KEY, value: fresh });
      return fresh;
    }
    const raw = existingRow.value;
    if (typeof raw !== "string") {
      throw new OfflineCounterCorruptError(
        "OFFLINE_DEVICE_CODE_CORRUPTED: stored meta.deviceCode is not a string",
      );
    }
    if (LEGACY_SHORT_HEX_DEVICE_RE.test(raw)) {
      const upgraded = `${raw.toLowerCase()}-${generateRandomHexBytes(6)}`;
      await offlineDb.meta.put({ key: LEGACY_DEVICE_CODE_META_KEY, value: raw });
      await offlineDb.meta.put({ key: DEVICE_CODE_KEY, value: upgraded });
      return upgraded;
    }
    if (!UPGRADED_DEVICE_CODE_RE.test(raw)) {
      throw new OfflineCounterCorruptError(
        "OFFLINE_DEVICE_CODE_CORRUPTED: stored meta.deviceCode is malformed",
      );
    }
    return raw;
  }

  const existing = await getMeta(DEVICE_CODE_KEY);
  if (existing !== null) {
    if (LEGACY_SHORT_HEX_DEVICE_RE.test(existing)) {
      const upgraded = `${existing.toLowerCase()}-${generateRandomHexBytes(6)}`;
      await setMeta(LEGACY_DEVICE_CODE_META_KEY, existing);
      await setMeta(DEVICE_CODE_KEY, upgraded);
      return upgraded;
    }
    if (!UPGRADED_DEVICE_CODE_RE.test(existing)) {
      throw new OfflineCounterCorruptError(
        "OFFLINE_DEVICE_CODE_CORRUPTED: invalid stored deviceCode",
      );
    }
    return existing;
  }
  const code = generateHighEntropyDeviceCode();
  await setMeta(DEVICE_CODE_KEY, code);
  return code;
}

export async function getDeviceCode(): Promise<string> {
  return withReceiptSequenceLock(async () => {
    if (offlineDb.meta && typeof offlineDb.transaction === "function") {
      return offlineDb.transaction("rw", offlineDb.meta, async () =>
        resolveOrMigrateDeviceCodeInMetaStore(),
      );
    }
    return resolveOrMigrateDeviceCodeInMetaStore();
  });
}

export async function allocateOfflineReceiptNumber(branchId: number): Promise<string> {
  if (!Number.isSafeInteger(branchId) || branchId <= 0) {
    throw new OfflineCounterCorruptError(`OFFLINE_BRANCH_ID_INVALID: ${String(branchId)}`);
  }
  return withReceiptSequenceLock(async () => {
    return offlineDb.transaction("rw", offlineDb.meta, async () => {
      const device = await resolveOrMigrateDeviceCodeInMetaStore();

      const existingSeqRow = await offlineDb.meta.get(RECEIPT_SEQ_KEY);
      let prevSeq = 0;
      if (existingSeqRow !== undefined) {
        const raw = existingSeqRow.value;
        if (typeof raw !== "string" || !VALID_STORED_SEQ_RE.test(raw)) {
          throw new OfflineCounterCorruptError(
            `OFFLINE_RECEIPT_SEQ_CORRUPTED: refusing to reset corrupt counter (${String(raw)})`,
          );
        }
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed >= Number.MAX_SAFE_INTEGER) {
          throw new OfflineCounterCorruptError(
            `OFFLINE_RECEIPT_SEQ_CORRUPTED: unsafe sequence integer (${raw})`,
          );
        }
        prevSeq = parsed;
      }
      const seq = prevSeq + 1;
      const formatted = `OFF-${branchId}-${device}-${seq}`;
      if (formatted.length > 40) {
        throw new OfflineCounterCorruptError(
          `OFFLINE_RECEIPT_NUMBER_OVERFLOW: length ${formatted.length} exceeds varchar(40)`,
        );
      }
      await offlineDb.meta.put({ key: RECEIPT_SEQ_KEY, value: String(seq) });
      return formatted;
    });
  });
}

export async function assertCanCapture(
  saleTotalIQD: number,
  kind: OfflineOutboxKind = "SALE",
  captureContext?: CaptureGrantCheckContext,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const total = validatedTotal(saleTotalIQD);
    const lastSync = await getLastSyncAt();
    if (!isCatalogFresh(lastSync)) {
      return {
        ok: false,
        reason:
          "الأسعار المحلية أقدم من ٤٨ ساعة — البيع الأوفلايني متوقف حتى مزامنةٍ ناجحة (القراءة والاستعلام متاحان)",
      };
    }
    const queued = kind === "RETURN" ? D(0) : await unresolvedIncomingTotal();
    if (kind !== "RETURN" && queued.plus(total).gt(OFFLINE_QUEUE_CAP_IQD)) {
      return {
        ok: false,
        reason: `بلغ طابور المزامنة سقفه (${OFFLINE_QUEUE_CAP_IQD.toLocaleString("en")} د.ع) — أعد الاتصال لتفريغه قبل قبول مبيعات جديدة`,
      };
    }
    if (kind === "SALE" && captureContext !== undefined) {
      const profile = captureContext.capturedByUserId
        ? null
        : await getOfflineProfile();
      const effectiveUserId = Number(
        captureContext.capturedByUserId ?? profile?.userId ?? 0,
      );
      const rawBranchId = captureContext.branchId;
      if (
        rawBranchId == null ||
        !Number.isInteger(Number(rawBranchId)) ||
        Number(rawBranchId) <= 0
      ) {
        return {
          ok: false,
          reason:
            "معرّف الفرع مفقود في سياق البيع الأوفلايني — اختر فرعاً صالحاً قبل حفظ العملية",
        };
      }
      const effectiveBranchId = Number(rawBranchId);
      const effectiveShiftId = Number(captureContext.shiftId ?? 0);
      if (captureContext.enforceOfflinePermPolicy) {
        const permSnap = await resolveOfflinePermSnapshot(
          effectiveUserId,
          effectiveBranchId,
        );
        if (!permSnap || !permSnap.canCreateRetailSale) {
          return { ok: false, reason: PERM_DENIED_OFFLINE_MESSAGE };
        }
      }
      const grantCheck = await resolveShiftCaptureGrantForCapture({
        userId: effectiveUserId,
        branchId: effectiveBranchId,
        shiftId: effectiveShiftId,
      });
      if (!grantCheck.ok) {
        return { ok: false, reason: grantCheck.reason };
      }
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason:
        "تعذّر التحقق من قيمة طابور المزامنة — تحقق من المبلغ والتخزين المحلي قبل قبول مبيعات جديدة",
    };
  }
}

export async function enqueueOfflineItem(args: {
  kind: OfflineOutboxKind;
  payload: OfflinePayload;
  offlineReceiptNumber: string;
  total: string;
  capturedByUserId?: number;
}): Promise<boolean> {
  try {
    const total = validatedTotal(args.total);
    const profile = args.capturedByUserId ? null : await getOfflineProfile();
    const capturedByUserId = Number(args.capturedByUserId ?? profile?.userId ?? 0);
    if (!Number.isInteger(capturedByUserId) || capturedByUserId <= 0) return false;
    const capturedAt = new Date().toISOString();
    const returnRefundShiftId =
      args.kind === "RETURN" &&
      "refund" in args.payload &&
      args.payload.refund &&
      typeof args.payload.refund === "object"
        ? (args.payload.refund as { shiftId?: number | null }).shiftId
        : null;
    const rawShiftCandidate =
      args.payload.shiftId != null
        ? Number(args.payload.shiftId)
        : returnRefundShiftId != null
          ? Number(returnRefundShiftId)
          : null;
    const capturedShiftId =
      rawShiftCandidate != null &&
      Number.isFinite(rawShiftCandidate) &&
      rawShiftCandidate > 0
        ? rawShiftCandidate
        : null;
    let captureProof: string | null = null;
    let keyId: string | null = null;
    let grantId: string | null = null;
    let grantIssuedAtMs: number | null = null;
    let grantExpiresAtMs: number | null = null;
    let grantToken: string | null = null;
    if (capturedShiftId != null && capturedShiftId > 0) {
      const grantRes = await resolveShiftCaptureGrantForCapture({
        userId: capturedByUserId,
        branchId: Number(args.payload.branchId),
        shiftId: capturedShiftId,
      });
      if (grantRes.ok) {
        keyId = grantRes.grant.keyId;
        grantId = grantRes.grant.grantId;
        grantIssuedAtMs = grantRes.grant.issuedAtServerMs;
        grantExpiresAtMs = grantRes.grant.expiresAtServerMs;
        grantToken = grantRes.grant.grantToken;
        captureProof = await computeOfflineCaptureProofHex(
          grantRes.grant.captureKeyHex,
          {
            kind: args.kind,
            keyId,
            grantId,
            grantIssuedAtMs,
            grantExpiresAtMs,
            grantToken,
            clientRequestId: args.payload.clientRequestId,
            offlineReceiptNumber: args.offlineReceiptNumber,
            capturedAt,
            branchId: Number(args.payload.branchId),
            capturedShiftId,
            capturedByUserId,
            payload: args.payload,
          },
        );
      }
    }
    if (
      args.kind === "SALE" &&
      (!captureProof ||
        !/^[0-9a-f]{64}$/i.test(captureProof) ||
        !grantToken ||
        !keyId ||
        !grantId)
    ) {
      return false;
    }
    const authenticatedEnvelopePlaintext = {
      __outboxBoundV4: 1 as const,
      payload: args.payload,
      binding: {
        clientRequestId: args.payload.clientRequestId,
        kind: args.kind,
        capturedByUserId,
        capturedShiftId,
        branchId: Number(args.payload.branchId),
        offlineReceiptNumber: args.offlineReceiptNumber,
        capturedAt,
        captureProof,
        keyId,
        grantId,
        grantIssuedAtMs,
        grantExpiresAtMs,
        grantToken,
      },
    };
    const itemAad = buildOutboxItemAad({
      clientRequestId: args.payload.clientRequestId,
      kind: args.kind,
      capturedByUserId,
      branchId: Number(args.payload.branchId),
      capturedShiftId,
    });
    const item: OfflineOutboxItem = {
      clientRequestId: args.payload.clientRequestId,
      kind: args.kind,
      payload: await encryptJson(authenticatedEnvelopePlaintext, itemAad),
      offlineReceiptNumber: args.offlineReceiptNumber,
      capturedAt,
      capturedByUserId,
      ...(capturedShiftId != null ? { capturedShiftId } : {}),
      ...(captureProof != null ? { captureProof } : {}),
      ...(keyId != null ? { keyId } : {}),
      ...(grantId != null ? { grantId } : {}),
      ...(grantIssuedAtMs != null ? { grantIssuedAtMs } : {}),
      ...(grantExpiresAtMs != null ? { grantExpiresAtMs } : {}),
      ...(grantToken != null ? { grantToken } : {}),
      shiftId: args.payload.shiftId ?? capturedShiftId ?? null,
      branchId: args.payload.branchId,
      status: "QUEUED",
      attempts: 0,
      lastError: null,
      total: args.total,
    };
    const lastSync = args.kind === "RETURN" ? null : await getLastSyncAt();
    const saved = await offlineDb.transaction("rw", offlineDb.outbox, async () => {
      if (await offlineDb.outbox.get(item.clientRequestId)) return false;
      if (args.kind !== "RETURN") {
        if (!isCatalogFresh(lastSync)) return false;
        if ((await unresolvedIncomingTotal()).plus(total).gt(OFFLINE_QUEUE_CAP_IQD)) {
          return false;
        }
      }
      await offlineDb.outbox.add(item);
      return true;
    });
    if (!saved) return false;
    void clearPreflightSaleIntent(item.clientRequestId);
    notifyOutboxChanged();
    return true;
  } catch {
    return false;
  }
}

export async function enqueueOfflineReturn(args: {
  payload: OfflineReturnPayload;
  offlineReceiptNumber: string;
  total: string;
  capturedByUserId?: number;
}): Promise<boolean> {
  return enqueueOfflineItem({ kind: "RETURN", ...args });
}

export async function enqueueOfflineSale(args: {
  payload: OfflineSalePayload;
  offlineReceiptNumber: string;
  total: string;
  capturedByUserId?: number;
}): Promise<boolean> {
  return enqueueOfflineItem({ kind: "SALE", ...args });
}

interface BoundOutboxPlaintextV4 {
  __outboxBoundV4: 1;
  payload: OfflinePayload;
  binding: {
    clientRequestId: string;
    kind: OfflineOutboxKind;
    capturedByUserId: number;
    capturedShiftId: number | null;
    branchId: number;
    offlineReceiptNumber: string;
    capturedAt: string;
    captureProof: string | null;
    keyId: string | null;
    grantId: string | null;
    grantIssuedAtMs: number | null;
    grantExpiresAtMs: number | null;
    grantToken: string | null;
  };
}

function isBoundOutboxPlaintextV4(v: unknown): v is BoundOutboxPlaintextV4 {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { __outboxBoundV4?: unknown }).__outboxBoundV4 === 1 &&
    typeof (v as { binding?: unknown }).binding === "object" &&
    (v as { binding?: unknown }).binding !== null
  );
}

export async function readItemPayload(item: OfflineOutboxItem): Promise<OfflinePayload> {
  if (isEncryptedEnvelope(item.payload)) {
    const wasLegacyZeroIv = isLegacyZeroIvEnvelope(item.payload);
    let decoded: OfflinePayload | BoundOutboxPlaintextV4;
    if (wasLegacyZeroIv) {
      decoded = await decryptJson<OfflinePayload>(item.payload);
      try {
        const migrated = await encryptJson(decoded);
        if (!isLegacyZeroIvEnvelope(migrated)) {
          await offlineDb.outbox.update(item.clientRequestId, { payload: migrated });
          item.payload = migrated;
        }
      } catch {
        /* keep decoded legacy payload */
      }
      return decoded as OfflinePayload;
    }

    const itemShift = item.shiftId != null ? Number(item.shiftId) : null;
    const itemCapturedShift =
      item.capturedShiftId !== undefined
        ? item.capturedShiftId != null
          ? Number(item.capturedShiftId)
          : null
        : itemShift;
    const candidateAad = Number.isInteger(item.capturedByUserId)
      ? buildOutboxItemAad({
          clientRequestId: item.clientRequestId,
          kind: item.kind ?? "SALE",
          capturedByUserId: Number(item.capturedByUserId),
          branchId: Number(item.branchId),
          capturedShiftId: itemCapturedShift,
        })
      : undefined;

    try {
      decoded = candidateAad
        ? await decryptJson<OfflinePayload | BoundOutboxPlaintextV4>(
            item.payload,
            candidateAad,
          )
        : await decryptJson<OfflinePayload | BoundOutboxPlaintextV4>(item.payload);
    } catch (aadErr) {
      if (
        item.grantToken != null ||
        item.keyId != null ||
        item.captureProof != null
      ) {
        throw new OfflineIdentityTamperError(
          "تعذّر التحقق التشفيري (AES-GCM AAD) من هوية الملتقط أو الوردية على العنصر المحلي — رُصد تلاعب بالحقول الخارجية",
        );
      }
      decoded = await decryptJson<OfflinePayload | BoundOutboxPlaintextV4>(
        item.payload,
      );
      void aadErr;
    }

    if (isBoundOutboxPlaintextV4(decoded)) {
      const b = decoded.binding;
      if (
        item.clientRequestId !== b.clientRequestId ||
        (item.kind ?? "SALE") !== b.kind ||
        !Number.isInteger(item.capturedByUserId) ||
        Number(item.capturedByUserId) !== Number(b.capturedByUserId) ||
        Number(item.branchId) !== Number(b.branchId) ||
        itemShift !== b.capturedShiftId ||
        itemCapturedShift !== b.capturedShiftId ||
        item.offlineReceiptNumber !== b.offlineReceiptNumber ||
        item.capturedAt !== b.capturedAt ||
        (item.captureProof ?? null) !== (b.captureProof ?? null) ||
        (item.keyId ?? null) !== (b.keyId ?? null) ||
        (item.grantId ?? null) !== (b.grantId ?? null) ||
        (item.grantIssuedAtMs ?? null) !== (b.grantIssuedAtMs ?? null) ||
        (item.grantExpiresAtMs ?? null) !== (b.grantExpiresAtMs ?? null) ||
        (item.grantToken ?? null) !== (b.grantToken ?? null)
      ) {
        throw new OfflineIdentityTamperError(
          "تعذّر التحقق من هوية الملتقط الأصلية على العنصر المحلي — رُصد تلاعب بحقول الهوية أو المنحة أو الوردية",
        );
      }
      return decoded.payload;
    }
    return decoded;
  }
  return item.payload as OfflinePayload;
}
