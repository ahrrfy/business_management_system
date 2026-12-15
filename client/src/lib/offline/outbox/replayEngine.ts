import { D } from "../../money";
import { isEncryptedEnvelope } from "../crypto";
import {
  offlineDb,
  type OfflineOutboxItem,
  type OfflineOutboxKind,
} from "../db";
import {
  LEGACY_OUTBOX_REVIEW_MESSAGE,
  partitionOutboxByIdentity,
} from "../outboxIdentity";
import { getDeviceCode, readItemPayload } from "./encryptedStorage";
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  OfflineIdentityTamperError,
  SENDING_LEASE_MS,
  SENT_RETENTION_MS,
  SERVER_ERROR_MAX_ATTEMPTS,
  flushState,
  notifyOutboxChanged,
  queuedTotalIQD,
  validatedTotal,
  type DismissParkedResult,
  type OfflinePayload,
  type OutboxSummary,
  type ShiftOutboxSummary,
  type ReissueFencedSaleResult,
  type ReplayApiMap,
  type ReplayArgs,
  type ReplaySaleApi,
} from "./typesAndConstants";

function toApiMap(api: ReplaySaleApi | ReplayApiMap): ReplayApiMap {
  return typeof api === "function" ? { SALE: api } : api;
}

function isSessionSecurityGateError(
  code: string | undefined,
  message: string,
): boolean {
  if (code !== "FORBIDDEN") return false;
  return (
    message.includes("mustChangePassword") ||
    message.includes("كلمة المرور المؤقتة") ||
    message.includes("المصادقة الثنائية") ||
    /\b2FA\b/i.test(message)
  );
}

function classifyTrpcError(err: unknown): {
  kind: "transport" | "unauthorized" | "server" | "business";
  message: string;
} {
  const anyErr = err as { data?: { code?: string }; message?: string };
  const code = anyErr?.data?.code;
  const message = anyErr?.message || "خطأ غير معروف";
  if (!code) return { kind: "transport", message };
  if (code === "UNAUTHORIZED" || isSessionSecurityGateError(code, message)) {
    return { kind: "unauthorized", message };
  }
  if (code === "INTERNAL_SERVER_ERROR" || code === "TIMEOUT") {
    return { kind: "server", message };
  }
  return { kind: "business", message };
}

async function cleanupSent(): Promise<void> {
  try {
    const cutoff = Date.now() - SENT_RETENTION_MS;
    const sent = await offlineDb.outbox.where("status").equals("SENT").toArray();
    const stale = sent
      .filter((i: OfflineOutboxItem) => new Date(i.capturedAt).getTime() < cutoff)
      .map((i: OfflineOutboxItem) => i.clientRequestId);
    if (stale.length) await offlineDb.outbox.bulkDelete(stale);
  } catch {
    // تنظيف تجميلي — فشله لا يهم.
  }
}

function leaseExpired(item: OfflineOutboxItem): boolean {
  return (
    item.status === "QUEUED" ||
    !Number.isFinite(item.sendingLeaseUntil) ||
    !item.sendingLeaseUntil ||
    item.sendingLeaseUntil <= Date.now()
  );
}

async function claimReplay(
  item: OfflineOutboxItem,
  parked = false,
): Promise<OfflineOutboxItem | null> {
  return offlineDb.transaction("rw", offlineDb.outbox, async () => {
    const current = await offlineDb.outbox.get(item.clientRequestId);
    if (!current || current.capturedByUserId !== item.capturedByUserId) {
      return null;
    }
    if (
      parked
        ? current.status !== "PARKED"
        : !["QUEUED", "SENDING"].includes(current.status) ||
          !leaseExpired(current)
    ) {
      return null;
    }
    const claimed = {
      ...current,
      status: "SENDING" as const,
      sendingToken: crypto.randomUUID(),
      sendingLeaseUntil: Date.now() + SENDING_LEASE_MS,
    };
    await offlineDb.outbox.update(current.clientRequestId, claimed);
    return claimed;
  });
}

async function updateClaimed(
  item: OfflineOutboxItem,
  patch: Partial<OfflineOutboxItem>,
): Promise<void> {
  await offlineDb.transaction("rw", offlineDb.outbox, async () => {
    const current = await offlineDb.outbox.get(item.clientRequestId);
    if (
      current?.status !== "SENDING" ||
      current.sendingToken !== item.sendingToken
    ) {
      return;
    }
    await offlineDb.outbox.update(item.clientRequestId, {
      ...patch,
      ...(patch.status && patch.status !== "SENDING"
        ? { sendingToken: null, sendingLeaseUntil: null }
        : {}),
    });
  });
}

export function isFencedParkedError(
  errorText: string | null | undefined,
): boolean {
  if (!errorText) return false;
  return (
    errorText.includes("إلغاء وتسييح") ||
    errorText.includes("إلغاء وتسييج") ||
    errorText.includes("إبطال صريح") ||
    errorText.includes("FENCED_NOT_COMMITTED")
  );
}

function isTransientCounterCollisionError(
  lastError: string | null | undefined,
): boolean {
  return (
    typeof lastError === "string" &&
    lastError.includes("تعذّر توليد رقم فاتورة فريد") &&
    !isFencedParkedError(lastError)
  );
}

async function rescueTransientCounterCollisionParkedItems(
  currentUserId: number,
): Promise<void> {
  const parked = await offlineDb.outbox.where("status").equals("PARKED").toArray();
  const recoverable = parked.filter(
    (item) =>
      item.capturedByUserId != null &&
      Number(item.capturedByUserId) === currentUserId &&
      item.attempts < SERVER_ERROR_MAX_ATTEMPTS &&
      isTransientCounterCollisionError(item.lastError),
  );
  if (recoverable.length === 0) return;
  await Promise.all(
    recoverable.map((item) =>
      offlineDb.outbox.update(item.clientRequestId, {
        status: "QUEUED",
      }),
    ),
  );
  notifyOutboxChanged();
}

export async function flushOutbox(
  api: ReplaySaleApi | ReplayApiMap,
  opts: { currentUserId: number; force?: boolean },
): Promise<void> {
  const apis = toApiMap(api);
  if (!Number.isInteger(opts.currentUserId) || opts.currentUserId <= 0) return;
  if (flushState.flushing) return;
  if (!opts?.force && Date.now() < flushState.backoffUntil) return;
  flushState.flushing = true;
  notifyOutboxChanged();
  try {
    await cleanupSent();
    await rescueTransientCounterCollisionParkedItems(opts.currentUserId);
    const deviceId = await getDeviceCode();
    let skippedKinds = 0;
    for (;;) {
      const queued = (
        await offlineDb.outbox
          .where("status")
          .anyOf("QUEUED", "SENDING")
          .sortBy("capturedAt")
      ).filter(leaseExpired);
      const { replayable, legacy } = partitionOutboxByIdentity(
        queued,
        opts.currentUserId,
      );
      if (legacy.length > 0) {
        await Promise.all(
          legacy.map((item) =>
            offlineDb.outbox.update(item.clientRequestId, {
              status: "PARKED",
              capturedByUserId: null,
              lastError: LEGACY_OUTBOX_REVIEW_MESSAGE,
            }),
          ),
        );
        notifyOutboxChanged();
      }
      const candidate = replayable[skippedKinds];
      if (!candidate) break;
      const next = await claimReplay(candidate);
      if (!next) continue;
      notifyOutboxChanged();
      const kindApi = apis[next.kind ?? "SALE"];
      if (!kindApi) {
        await updateClaimed(next, { status: "QUEUED" });
        skippedKinds += 1;
        continue;
      }
      let payload: OfflinePayload;
      try {
        payload = await readItemPayload(next);
      } catch (decodeErr) {
        const tamperMsg =
          decodeErr instanceof OfflineIdentityTamperError
            ? decodeErr.message
            : "تعذّر فكّ تشفير العنصر محلياً — راجع المدير (مفتاح الجهاز تغيّر؟)";
        await updateClaimed(next, {
          status: "PARKED",
          lastError: tamperMsg,
        });
        notifyOutboxChanged();
        continue;
      }
      const heartbeat = setInterval(() => {
        void updateClaimed(next, {
          sendingLeaseUntil: Date.now() + SENDING_LEASE_MS,
        }).catch(() => {});
      }, SENDING_LEASE_MS / 3);
      try {
        const res = await kindApi({
          payload,
          capturedAt: next.capturedAt,
          offlineReceiptNumber: next.offlineReceiptNumber,
          deviceId,
          ...(next.capturedByUserId != null
            ? { capturedByUserId: next.capturedByUserId }
            : {}),
          ...(next.capturedShiftId != null
            ? { capturedShiftId: next.capturedShiftId }
            : {}),
          ...(next.captureProof != null
            ? { captureProof: next.captureProof }
            : {}),
          ...(next.keyId != null ? { keyId: next.keyId } : {}),
          ...(next.grantId != null ? { grantId: next.grantId } : {}),
          ...(next.grantIssuedAtMs != null
            ? { grantIssuedAtMs: next.grantIssuedAtMs }
            : {}),
          ...(next.grantExpiresAtMs != null
            ? { grantExpiresAtMs: next.grantExpiresAtMs }
            : {}),
          ...(next.grantToken != null ? { grantToken: next.grantToken } : {}),
        });
        await updateClaimed(next, {
          status: "SENT",
          lastError: null,
          ...(res.invoiceNumber
            ? ({
                resultInvoiceNumber: res.invoiceNumber,
              } as Partial<OfflineOutboxItem>)
            : {}),
        });
        flushState.backoffMs = BACKOFF_MIN_MS;
        flushState.needsLogin = false;
        notifyOutboxChanged();
      } catch (err) {
        const cls = classifyTrpcError(err);
        if (cls.kind === "transport") {
          await updateClaimed(next, { status: "QUEUED", lastError: null });
          flushState.backoffUntil = Date.now() + flushState.backoffMs;
          flushState.backoffMs = Math.min(
            flushState.backoffMs * 2,
            BACKOFF_MAX_MS,
          );
          break;
        }
        if (cls.kind === "unauthorized") {
          await updateClaimed(next, { status: "QUEUED", lastError: null });
          flushState.needsLogin = true;
          break;
        }
        if (cls.kind === "server") {
          const attempts = next.attempts + 1;
          if (attempts >= SERVER_ERROR_MAX_ATTEMPTS) {
            await updateClaimed(next, {
              status: "PARKED",
              attempts,
              lastError: cls.message,
            });
          } else {
            await updateClaimed(next, {
              status: "QUEUED",
              attempts,
              lastError: cls.message,
            });
            flushState.backoffUntil = Date.now() + flushState.backoffMs;
            flushState.backoffMs = Math.min(
              flushState.backoffMs * 2,
              BACKOFF_MAX_MS,
            );
            notifyOutboxChanged();
            break;
          }
        } else {
          await updateClaimed(next, {
            status: "PARKED",
            attempts: next.attempts + 1,
            lastError: cls.message,
          });
        }
        notifyOutboxChanged();
      } finally {
        clearInterval(heartbeat);
      }
    }
  } finally {
    flushState.flushing = false;
    notifyOutboxChanged();
  }
}

export async function readOutboxSummary(): Promise<OutboxSummary> {
  try {
    const [queued, sending, parked, sent] = await Promise.all([
      offlineDb.outbox.where("status").equals("QUEUED").count(),
      offlineDb.outbox.where("status").equals("SENDING").count(),
      offlineDb.outbox.where("status").equals("PARKED").count(),
      offlineDb.outbox.where("status").equals("SENT").count(),
    ]);
    return {
      queued: queued + sending,
      parked,
      sentRecent: sent,
      queuedTotal: await queuedTotalIQD(),
      flushing: flushState.flushing,
      needsLogin: flushState.needsLogin,
    };
  } catch (err) {
    return {
      queued: 0,
      parked: 0,
      sentRecent: 0,
      queuedTotal: 0,
      flushing: false,
      needsLogin: false,
      readError: err instanceof Error ? err.message : "تعذّر قراءة مخزن العمليات المحلية",
    };
  }
}

export async function readShiftOutboxSummary(
  shiftId?: number | null,
): Promise<ShiftOutboxSummary> {
  try {
    const items = await offlineDb.outbox
      .where("status")
      .anyOf("QUEUED", "SENDING", "PARKED")
      .toArray();
    let unreadableCount = 0;
    const hydrated = await Promise.all(
      items.map(async (item) => {
        let decodedPayload: Record<string, unknown> | null = null;
        let payloadUnreadable = false;
        try {
          decodedPayload = (await readItemPayload(item)) as unknown as Record<
            string,
            unknown
          >;
        } catch {
          if (
            item.payload &&
            typeof item.payload === "object" &&
            !isEncryptedEnvelope(item.payload)
          ) {
            decodedPayload = item.payload as Record<string, unknown>;
          } else {
            payloadUnreadable = true;
          }
        }
        const refundObj =
          decodedPayload?.refund && typeof decodedPayload.refund === "object"
            ? (decodedPayload.refund as {
                shiftId?: number | null;
                method?: string;
                amount?: string;
              })
            : null;
        const payloadShiftId =
          (decodedPayload?.shiftId as number | null | undefined) ??
          refundObj?.shiftId ??
          null;
        const resolvedShiftId =
          item.capturedShiftId ?? item.shiftId ?? payloadShiftId;
        if (payloadUnreadable && resolvedShiftId == null) {
          unreadableCount += 1;
        } else if (
          payloadUnreadable &&
          (shiftId == null || Number(resolvedShiftId) === Number(shiftId)) &&
          (!item.total || Number.isNaN(Number(item.total)))
        ) {
          unreadableCount += 1;
        }

        let cashAmountD = validatedTotal(item.total || "0", true);
        if (decodedPayload) {
          if (item.kind === "RETURN") {
            if (refundObj?.method && refundObj.method !== "CASH") {
              cashAmountD = D(0);
            } else if (refundObj?.amount != null) {
              cashAmountD = validatedTotal(refundObj.amount, true);
            }
          } else if (item.kind === "RECEPTION") {
            if (
              typeof decodedPayload.paymentMethod === "string" &&
              decodedPayload.paymentMethod !== "CASH"
            ) {
              cashAmountD = D(0);
            } else if (decodedPayload.paidAmount != null) {
              cashAmountD = validatedTotal(
                String(decodedPayload.paidAmount),
                true,
              );
            }
          } else {
            const legs = Array.isArray(decodedPayload.payments)
              ? (decodedPayload.payments as Array<{
                  method?: string;
                  amount?: string;
                }>)
              : null;
            const singlePay =
              decodedPayload.payment &&
              typeof decodedPayload.payment === "object"
                ? (decodedPayload.payment as {
                    method?: string;
                    amount?: string;
                  })
                : null;
            if (legs && legs.length > 0) {
              cashAmountD = legs.reduce(
                (acc, leg) =>
                  leg?.method === "CASH"
                    ? acc.plus(validatedTotal(leg.amount ?? "0", true))
                    : acc,
                D(0),
              );
            } else if (singlePay?.method && singlePay.method !== "CASH") {
              cashAmountD = D(0);
            } else if (singlePay?.amount != null) {
              cashAmountD = validatedTotal(singlePay.amount, true);
            }
          }
        }
        return { item, resolvedShiftId, cashAmountD };
      }),
    );

    const shiftItems =
      shiftId != null
        ? hydrated.filter(
            ({ resolvedShiftId }) =>
              resolvedShiftId != null &&
              Number(resolvedShiftId) === Number(shiftId),
          )
        : hydrated;

    const netCashD = shiftItems.reduce(
      (sum, { item, cashAmountD }) =>
        item.kind === "RETURN"
          ? sum.minus(cashAmountD)
          : sum.plus(cashAmountD),
      D(0),
    );
    return {
      status: "ok",
      queued: shiftItems.length,
      queuedTotal: netCashD.toDecimalPlaces(2).toNumber(),
      unreadableCount,
    };
  } catch (err) {
    return {
      status: "error",
      queued: 0,
      queuedTotal: 0,
      unreadableCount: 0,
      error:
        err instanceof Error
          ? err.message
          : "تعذّر قراءة مخزن العمليات المحلية (IndexedDB)",
    };
  }
}

export async function listOutboxItems(): Promise<OfflineOutboxItem[]> {
  try {
    const items = await offlineDb.outbox.toArray();
    return items.sort((a: OfflineOutboxItem, b: OfflineOutboxItem) =>
      b.capturedAt.localeCompare(a.capturedAt),
    );
  } catch {
    return [];
  }
}

export async function requeueParkedItem(
  clientRequestId: string,
): Promise<void> {
  await offlineDb.transaction("rw", offlineDb.outbox, async () => {
    const current = await offlineDb.outbox.get(clientRequestId);
    if (current?.status !== "PARKED") return;
    await offlineDb.outbox.update(clientRequestId, {
      status: "QUEUED",
      lastError: null,
      sendingToken: null,
      sendingLeaseUntil: null,
    });
  });
  notifyOutboxChanged();
}

export async function replayParkedWithApproval(
  clientRequestId: string,
  api: ReplaySaleApi | ReplayApiMap,
): Promise<{ ok: boolean; error?: string }> {
  const parked = await offlineDb.outbox.get(clientRequestId);
  if (!parked || parked.status !== "PARKED") {
    return { ok: false, error: "العنصر لم يعد معلَّقاً" };
  }
  const kindApi = toApiMap(api)[parked.kind ?? "SALE"];
  if (!kindApi) {
    return {
      ok: false,
      error:
        "هذا النوع لا يُرحَّل من هذه الشاشة — افتح شاشته أو شارة المزامنة العامّة",
    };
  }
  const item = await claimReplay(parked, true);
  if (!item) return { ok: false, error: "العنصر قيد المعالجة في نافذة أخرى" };
  notifyOutboxChanged();
  const heartbeat = setInterval(() => {
    void updateClaimed(item, {
      sendingLeaseUntil: Date.now() + SENDING_LEASE_MS,
    }).catch(() => {});
  }, SENDING_LEASE_MS / 3);
  try {
    const deviceId = await getDeviceCode();
    const res = await kindApi({
      payload: await readItemPayload(item),
      capturedAt: item.capturedAt,
      offlineReceiptNumber: item.offlineReceiptNumber,
      deviceId,
      ...(item.capturedByUserId != null
        ? { capturedByUserId: item.capturedByUserId }
        : {}),
      ...(item.capturedShiftId != null
        ? { capturedShiftId: item.capturedShiftId }
        : {}),
      ...(item.captureProof != null ? { captureProof: item.captureProof } : {}),
      ...(item.keyId != null ? { keyId: item.keyId } : {}),
      ...(item.grantId != null ? { grantId: item.grantId } : {}),
      ...(item.grantIssuedAtMs != null
        ? { grantIssuedAtMs: item.grantIssuedAtMs }
        : {}),
      ...(item.grantExpiresAtMs != null
        ? { grantExpiresAtMs: item.grantExpiresAtMs }
        : {}),
      ...(item.grantToken != null ? { grantToken: item.grantToken } : {}),
    });
    await updateClaimed(item, {
      status: "SENT",
      lastError: null,
      ...(res.invoiceNumber
        ? ({
            resultInvoiceNumber: res.invoiceNumber,
          } as Partial<OfflineOutboxItem>)
        : {}),
    });
    notifyOutboxChanged();
    return { ok: true };
  } catch (err) {
    const cls = classifyTrpcError(err);
    await updateClaimed(item, {
      status: "PARKED",
      attempts: item.attempts + 1,
      lastError: cls.message,
    });
    notifyOutboxChanged();
    return { ok: false, error: cls.message };
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * B1 (PR #6): ترحيل مفوّض من مدير/مالك لعنصر QUEUED التُقط بجلسة مستخدم آخر على نفس الجهاز،
 * دون الحاجة لتسجيل دخول الموظف الأصلي — يمرّ عبر نفس بوابة التحقق/الحجر الخادمية.
 */
export async function replayDelegatedQueuedItem(
  clientRequestId: string,
  api: ReplaySaleApi | ReplayApiMap,
): Promise<{ ok: boolean; error?: string }> {
  const queued = await offlineDb.outbox.get(clientRequestId);
  if (!queued || (queued.status !== "QUEUED" && queued.status !== "SENDING")) {
    return { ok: false, error: "العنصر ليس بانتظار المزامنة حاليا" };
  }
  const kindApi = toApiMap(api)[queued.kind ?? "SALE"];
  if (!kindApi) {
    return {
      ok: false,
      error: "هذا النوع لا يرحل من هذه الشاشة — افتح شاشته او شارة المزامنة العامة",
    };
  }
  const item = await claimReplay(queued, false);
  if (!item) return { ok: false, error: "العنصر قيد المعالجة في نافذة اخرى" };
  notifyOutboxChanged();
  const heartbeat = setInterval(() => {
    void updateClaimed(item, {
      sendingLeaseUntil: Date.now() + SENDING_LEASE_MS,
    }).catch(() => {});
  }, SENDING_LEASE_MS / 3);
  try {
    const deviceId = await getDeviceCode();
    const res = await kindApi({
      payload: await readItemPayload(item),
      capturedAt: item.capturedAt,
      offlineReceiptNumber: item.offlineReceiptNumber,
      deviceId,
      ...(item.capturedByUserId != null
        ? { capturedByUserId: item.capturedByUserId }
        : {}),
      ...(item.capturedShiftId != null
        ? { capturedShiftId: item.capturedShiftId }
        : {}),
      ...(item.captureProof != null ? { captureProof: item.captureProof } : {}),
      ...(item.keyId != null ? { keyId: item.keyId } : {}),
      ...(item.grantId != null ? { grantId: item.grantId } : {}),
      ...(item.grantIssuedAtMs != null
        ? { grantIssuedAtMs: item.grantIssuedAtMs }
        : {}),
      ...(item.grantExpiresAtMs != null
        ? { grantExpiresAtMs: item.grantExpiresAtMs }
        : {}),
      ...(item.grantToken != null ? { grantToken: item.grantToken } : {}),
    });
    await updateClaimed(item, {
      status: "SENT",
      lastError: null,
      ...(res.invoiceNumber
        ? ({
            resultInvoiceNumber: res.invoiceNumber,
          } as Partial<OfflineOutboxItem>)
        : {}),
    });
    notifyOutboxChanged();
    return { ok: true };
  } catch (err) {
    const cls = classifyTrpcError(err);
    await updateClaimed(item, {
      status: cls.kind === "transport" || cls.kind === "server" ? "QUEUED" : "PARKED",
      attempts: item.attempts + 1,
      lastError: cls.message,
    });
    notifyOutboxChanged();
    return { ok: false, error: cls.message };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function markOutboxItemSent(
  clientRequestId: string,
  invoiceNumber?: string | null,
): Promise<void> {
  await offlineDb.transaction("rw", offlineDb.outbox, async () => {
    const current = await offlineDb.outbox.get(clientRequestId);
    if (!current) return;
    await offlineDb.outbox.update(clientRequestId, {
      status: "SENT",
      lastError: null,
      sendingToken: null,
      sendingLeaseUntil: null,
      ...(invoiceNumber ? { resultInvoiceNumber: invoiceNumber } : {}),
    });
  });
  notifyOutboxChanged();
}

export async function removeResolvedOutboxItem(
  clientRequestId: string,
): Promise<void> {
  await offlineDb.transaction("rw", offlineDb.outbox, async () => {
    if (typeof offlineDb.outbox.delete === "function") {
      await offlineDb.outbox.delete(clientRequestId);
    } else if (typeof offlineDb.outbox.bulkDelete === "function") {
      await offlineDb.outbox.bulkDelete([clientRequestId]);
    }
  });
  notifyOutboxChanged();
}

export async function reissueParkedSaleItem(
  clientRequestId: string,
  reissueApi: (args: ReplayArgs) => Promise<ReissueFencedSaleResult>,
): Promise<{
  ok: boolean;
  outcome?: "POSTED" | "ALREADY_COMMITTED" | "CAPTURED_IN_RECOVERY";
  invoiceNumber?: string;
  message?: string;
  error?: string;
}> {
  const parked = await offlineDb.outbox.get(clientRequestId);
  if (!parked || parked.status !== "PARKED") {
    return { ok: false, error: "العنصر لم يعد معلَّقاً" };
  }
  if ((parked.kind ?? "SALE") !== "SALE") {
    return {
      ok: false,
      error: "إعادة الترحيل بمعرّف بديل متاحة لمبيعات التجزئة فقط",
    };
  }
  const item = await claimReplay(parked, true);
  if (!item) {
    return { ok: false, error: "العنصر قيد المعالجة في نافذة أخرى" };
  }
  notifyOutboxChanged();
  const heartbeat = setInterval(() => {
    void updateClaimed(item, {
      sendingLeaseUntil: Date.now() + SENDING_LEASE_MS,
    }).catch(() => {});
  }, SENDING_LEASE_MS / 3);
  try {
    const deviceId = await getDeviceCode();
    const res = await reissueApi({
      payload: await readItemPayload(item),
      capturedAt: item.capturedAt,
      offlineReceiptNumber: item.offlineReceiptNumber,
      deviceId,
      ...(item.capturedByUserId != null
        ? { capturedByUserId: item.capturedByUserId }
        : {}),
      ...(item.capturedShiftId != null
        ? { capturedShiftId: item.capturedShiftId }
        : {}),
      ...(item.captureProof != null ? { captureProof: item.captureProof } : {}),
      ...(item.keyId != null ? { keyId: item.keyId } : {}),
      ...(item.grantId != null ? { grantId: item.grantId } : {}),
      ...(item.grantIssuedAtMs != null
        ? { grantIssuedAtMs: item.grantIssuedAtMs }
        : {}),
      ...(item.grantExpiresAtMs != null
        ? { grantExpiresAtMs: item.grantExpiresAtMs }
        : {}),
      ...(item.grantToken != null ? { grantToken: item.grantToken } : {}),
    });
    if (res.status === "CAPTURED_IN_RECOVERY") {
      await updateClaimed(item, { status: "SENT", lastError: null });
      await removeResolvedOutboxItem(item.clientRequestId);
      return {
        ok: true,
        outcome: "CAPTURED_IN_RECOVERY",
        message: res.message,
      };
    }
    await updateClaimed(item, {
      status: "SENT",
      lastError: null,
      ...(res.invoiceNumber ? { resultInvoiceNumber: res.invoiceNumber } : {}),
    });
    notifyOutboxChanged();
    return {
      ok: true,
      outcome: res.status,
      invoiceNumber: res.invoiceNumber,
      message: res.message,
    };
  } catch (err) {
    const cls = classifyTrpcError(err);
    await updateClaimed(item, {
      status: "PARKED",
      attempts: item.attempts + 1,
      lastError: item.lastError ?? cls.message,
    });
    notifyOutboxChanged();
    return { ok: false, error: cls.message };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function dismissParkedOutboxItemClient(
  clientRequestId: string,
  dismissApi: (args: {
    branchId: number;
    clientRequestId: string;
    kind: OfflineOutboxKind;
    offlineReceiptNumber: string;
    total: string;
    lastError?: string;
  }) => Promise<DismissParkedResult>,
): Promise<{
  ok: boolean;
  outcome?: "ALREADY_COMMITTED" | "SERVER_DISCARDED" | "DISMISSED";
  invoiceNumber?: string;
  message?: string;
  error?: string;
}> {
  const parked = await offlineDb.outbox.get(clientRequestId);
  if (!parked || parked.status !== "PARKED") {
    return { ok: false, error: "العنصر لم يعد معلَّقاً" };
  }
  const item = await claimReplay(parked, true);
  if (!item) {
    return { ok: false, error: "العنصر قيد المعالجة في نافذة أخرى" };
  }
  notifyOutboxChanged();
  try {
    const res = await dismissApi({
      branchId: item.branchId,
      clientRequestId: item.clientRequestId,
      kind: item.kind ?? "SALE",
      offlineReceiptNumber: item.offlineReceiptNumber,
      total: item.total,
      ...(item.lastError ? { lastError: item.lastError } : {}),
    });
    if (res.status === "ALREADY_COMMITTED") {
      await updateClaimed(item, {
        status: "SENT",
        lastError: null,
        ...(res.invoiceNumber ? { resultInvoiceNumber: res.invoiceNumber } : {}),
      });
      notifyOutboxChanged();
      return {
        ok: true,
        outcome: "ALREADY_COMMITTED",
        invoiceNumber: res.invoiceNumber,
        message: res.message,
      };
    }
    await updateClaimed(item, { status: "SENT", lastError: null });
    await removeResolvedOutboxItem(item.clientRequestId);
    return {
      ok: true,
      outcome: res.status,
      message: res.message,
    };
  } catch (err) {
    const cls = classifyTrpcError(err);
    await updateClaimed(item, {
      status: "PARKED",
      lastError: item.lastError,
    });
    notifyOutboxChanged();
    return { ok: false, error: cls.message };
  }
}
