import { decryptJson, encryptJson } from "../crypto";
import { getMeta, setMeta } from "../db";
import {
  OFFLINE_AUTH_BROADCAST_CHANNEL,
  OFFLINE_REVOKE_EPOCH_STORAGE_KEY,
  OFFLINE_SESSION_EPOCH_STORAGE_KEY,
  broadcastCrossTabOfflineRevocation,
  clearOfflinePermSnapshot,
  readCrossTabRevokedAtMs,
  readCrossTabSessionEpoch,
} from "../pinLock";
import type { OfflineShiftCaptureGrant } from "@shared/offlineCaptureProof";
import {
  buildShiftGrantAad,
  bytesToHexLocal,
  hexToBytesLocal,
  isValidShiftCaptureGrant,
  type PersistedShiftGrantPlaintextV4,
  type SerializedMetaCipherV4,
} from "../outboxAad";
import {
  ENCRYPTED_SHIFT_GRANT_META_KEY,
  OFFLINE_SHIFT_GRANT_TTL_MS,
} from "./typesAndConstants";

let activeShiftCaptureGrant: OfflineShiftCaptureGrant | null = null;
let activeShiftGrantSavedAtMs = 0;
let activeShiftGrantExpiresAtMs = 0;
let grantMutationEpoch = 0;

function wipeInMemoryGrantOnly(): void {
  ++grantMutationEpoch;
  activeShiftCaptureGrant = null;
  activeShiftGrantSavedAtMs = 0;
  activeShiftGrantExpiresAtMs = 0;
}

if (typeof window !== "undefined") {
  try {
    window.addEventListener("storage", (ev) => {
      if (
        ev.key === OFFLINE_REVOKE_EPOCH_STORAGE_KEY ||
        ev.key === OFFLINE_SESSION_EPOCH_STORAGE_KEY ||
        ev.key === "alroya.offlineRevokeSignal.v4"
      ) {
        wipeInMemoryGrantOnly();
      }
    });
  } catch {
    /* noop */
  }
}

if (typeof BroadcastChannel !== "undefined") {
  try {
    const grantBc = new BroadcastChannel(OFFLINE_AUTH_BROADCAST_CHANNEL);
    grantBc.onmessage = (ev) => {
      if (ev?.data?.type === "REVOKE_ALL") {
        wipeInMemoryGrantOnly();
      }
    };
  } catch {
    /* noop */
  }
}

export async function setActiveOfflineCaptureGrant(
  grant: OfflineShiftCaptureGrant | null | undefined,
  opts?: { expectedSessionEpoch?: number; expectedUserId?: number | null },
): Promise<boolean> {
  if (!isValidShiftCaptureGrant(grant)) {
    await clearActiveOfflineCaptureGrant();
    return false;
  }
  const currentSessionEpoch = readCrossTabSessionEpoch();
  if (
    opts?.expectedSessionEpoch !== undefined &&
    opts.expectedSessionEpoch !== currentSessionEpoch
  ) {
    return false;
  }
  if (
    opts?.expectedUserId != null &&
    Number(opts.expectedUserId) !== Number(grant.userId)
  ) {
    return false;
  }
  const revokedAtMs = readCrossTabRevokedAtMs();
  if (revokedAtMs > 0 && grant.issuedAtServerMs <= revokedAtMs) {
    return false;
  }

  const epoch = ++grantMutationEpoch;
  const now = Math.max(Date.now(), revokedAtMs + 1);
  const serverRemainingMs = Math.max(
    0,
    grant.expiresAtServerMs - grant.issuedAtServerMs,
  );
  const expiresAtClientMs = Math.min(
    grant.expiresAtServerMs,
    now + Math.min(serverRemainingMs, OFFLINE_SHIFT_GRANT_TTL_MS),
  );
  activeShiftCaptureGrant = { ...grant };
  activeShiftGrantSavedAtMs = now;
  activeShiftGrantExpiresAtMs = expiresAtClientMs;
  try {
    const payload: PersistedShiftGrantPlaintextV4 = {
      __shiftGrantV4: 1,
      grant: { ...grant },
      savedAtClientMs: now,
      expiresAtClientMs,
    };
    const aad = buildShiftGrantAad(grant.userId, grant.branchId, grant.shiftId);
    const env = await encryptJson(payload, aad);
    if (
      epoch !== grantMutationEpoch ||
      (opts?.expectedSessionEpoch !== undefined &&
        opts.expectedSessionEpoch !== readCrossTabSessionEpoch())
    ) {
      wipeInMemoryGrantOnly();
      return false;
    }
    const serialized: SerializedMetaCipherV4 = {
      __metaCipherV4: 1,
      userId: grant.userId,
      branchId: grant.branchId,
      shiftId: grant.shiftId,
      ivHex: bytesToHexLocal(env.iv),
      dataHex: bytesToHexLocal(env.data),
    };
    await setMeta(ENCRYPTED_SHIFT_GRANT_META_KEY, JSON.stringify(serialized));
  } catch {
    /* keep validated RAM grant if IndexedDB unavailable */
  }
  return true;
}

export async function clearActiveOfflineCaptureGrant(
  reason = "grant_cleared",
): Promise<void> {
  wipeInMemoryGrantOnly();
  if (reason === "no_open_shift_on_server") {
    await setMeta(ENCRYPTED_SHIFT_GRANT_META_KEY, "");
    return;
  }
  broadcastCrossTabOfflineRevocation(reason);
  await Promise.allSettled([
    setMeta(ENCRYPTED_SHIFT_GRANT_META_KEY, ""),
    clearOfflinePermSnapshot(),
  ]);
}

export type ShiftGrantResolution =
  | { ok: true; grant: OfflineShiftCaptureGrant }
  | {
      ok: false;
      code: "CRYPTO_UNAVAILABLE" | "MISSING" | "EXPIRED" | "MISMATCH";
      reason: string;
    };

const EXPIRED_GRANT_MESSAGE =
  "انتهت صلاحية منحة الالتقاط دون اتصال لهذه الوردية (تجاوز الانقطاع ٤٨ ساعة أو عُدِّلت ساعة الجهاز) — أعد الاتصال بخادم الفرع لتجديد الوردية قبل تسجيل مبيعات جديدة. المبيعات المحفوظة سابقاً باقية للمزامنة.";
const MISSING_GRANT_MESSAGE =
  "لا تتوفر منحة التقاط مشفّرة صالحة لهذه الوردية على هذا الجهاز — اتصل بخادم الفرع لفتح/تأكيد الوردية قبل البيع دون اتصال.";
const MISMATCH_GRANT_MESSAGE =
  "منحة الوردية المحلية لا تطابق الموظف أو الفرع أو الوردية الحالية — أعد الاتصال بخادم الفرع لتحديث الجلسة قبل البيع دون اتصال.";
export const PERM_DENIED_OFFLINE_MESSAGE =
  "لا تتوفر صلاحية بيع موثّقة وسارية لهذا الحساب دون اتصال — يُمنع الحفظ المحلي حتى إعادة الاتصال والتحقق من الصلاحيات.";

export async function resolveShiftCaptureGrantForCapture(params: {
  userId: number;
  branchId: number;
  shiftId: number;
}): Promise<ShiftGrantResolution> {
  if (!globalThis.crypto?.subtle) {
    return {
      ok: false,
      code: "CRYPTO_UNAVAILABLE",
      reason:
        "واجهة التشفير المحلي (WebCrypto) غير متاحة — لا يمكن إصدار ختم إثبات البيع دون اتصال.",
    };
  }
  if (
    !Number.isSafeInteger(params.userId) ||
    params.userId <= 0 ||
    !Number.isSafeInteger(params.branchId) ||
    params.branchId <= 0 ||
    !Number.isSafeInteger(params.shiftId) ||
    params.shiftId <= 0
  ) {
    return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
  }

  const now = Date.now();
  const revokedAtMs = readCrossTabRevokedAtMs();

  if (activeShiftCaptureGrant) {
    if (
      revokedAtMs > 0 &&
      (activeShiftGrantSavedAtMs <= revokedAtMs ||
        activeShiftCaptureGrant.issuedAtServerMs <= revokedAtMs)
    ) {
      wipeInMemoryGrantOnly();
      return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
    }
    if (
      activeShiftCaptureGrant.userId === params.userId &&
      activeShiftCaptureGrant.branchId === params.branchId &&
      activeShiftCaptureGrant.shiftId === params.shiftId
    ) {
      if (
        (activeShiftGrantExpiresAtMs > 0 && now > activeShiftGrantExpiresAtMs) ||
        now > activeShiftCaptureGrant.expiresAtServerMs ||
        now < activeShiftCaptureGrant.issuedAtServerMs - 5 * 60_000
      ) {
        wipeInMemoryGrantOnly();
        return { ok: false, code: "EXPIRED", reason: EXPIRED_GRANT_MESSAGE };
      }
      return { ok: true, grant: activeShiftCaptureGrant };
    }
  }

  const rawCipher = await getMeta(ENCRYPTED_SHIFT_GRANT_META_KEY);
  if (!rawCipher) {
    return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
  }

  const lastOpenShiftRaw = await getMeta("lastOpenShift");
  if (
    lastOpenShiftRaw !== null &&
    lastOpenShiftRaw !== "" &&
    lastOpenShiftRaw.startsWith("{")
  ) {
    try {
      const parsedShift = JSON.parse(lastOpenShiftRaw) as {
        id?: number;
        branchId?: number;
      };
      if (
        (parsedShift.id != null && Number(parsedShift.id) !== params.shiftId) ||
        (parsedShift.branchId != null &&
          Number(parsedShift.branchId) !== params.branchId)
      ) {
        return { ok: false, code: "MISMATCH", reason: MISMATCH_GRANT_MESSAGE };
      }
    } catch {
      return { ok: false, code: "MISMATCH", reason: MISMATCH_GRANT_MESSAGE };
    }
  }

  try {
    const parsedCipher = JSON.parse(
      rawCipher,
    ) as Partial<SerializedMetaCipherV4>;
    if (parsedCipher?.__metaCipherV4 !== 1) {
      return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
    }
    if (
      Number(parsedCipher.userId) !== params.userId ||
      Number(parsedCipher.branchId) !== params.branchId ||
      Number(parsedCipher.shiftId) !== params.shiftId
    ) {
      return { ok: false, code: "MISMATCH", reason: MISMATCH_GRANT_MESSAGE };
    }
    const iv = hexToBytesLocal(parsedCipher.ivHex ?? "");
    const data = hexToBytesLocal(parsedCipher.dataHex ?? "");
    if (!iv || iv.byteLength !== 12 || !data || data.byteLength === 0) {
      return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
    }
    const aad = buildShiftGrantAad(
      params.userId,
      params.branchId,
      params.shiftId,
    );
    const decoded = await decryptJson<PersistedShiftGrantPlaintextV4>(
      { enc: true, v: 1, iv, data },
      aad,
    );
    if (
      !decoded ||
      decoded.__shiftGrantV4 !== 1 ||
      !isValidShiftCaptureGrant(decoded.grant) ||
      !Number.isFinite(decoded.expiresAtClientMs) ||
      !Number.isFinite(decoded.savedAtClientMs)
    ) {
      return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
    }
    if (
      revokedAtMs > 0 &&
      (decoded.savedAtClientMs <= revokedAtMs ||
        decoded.grant.issuedAtServerMs <= revokedAtMs)
    ) {
      return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
    }
    if (
      decoded.grant.userId !== params.userId ||
      decoded.grant.branchId !== params.branchId ||
      decoded.grant.shiftId !== params.shiftId
    ) {
      return { ok: false, code: "MISMATCH", reason: MISMATCH_GRANT_MESSAGE };
    }
    const hardDeadlineMs = Math.min(
      decoded.expiresAtClientMs,
      decoded.grant.expiresAtServerMs,
    );
    if (
      now > hardDeadlineMs ||
      now < decoded.grant.issuedAtServerMs - 5 * 60_000
    ) {
      return { ok: false, code: "EXPIRED", reason: EXPIRED_GRANT_MESSAGE };
    }
    activeShiftCaptureGrant = { ...decoded.grant };
    activeShiftGrantSavedAtMs = decoded.savedAtClientMs;
    activeShiftGrantExpiresAtMs = hardDeadlineMs;
    return { ok: true, grant: activeShiftCaptureGrant };
  } catch {
    return { ok: false, code: "MISSING", reason: MISSING_GRANT_MESSAGE };
  }
}
