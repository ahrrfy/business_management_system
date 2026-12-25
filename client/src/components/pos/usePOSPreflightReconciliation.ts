import { useCallback, useEffect, useRef, useState } from "react";
import type { POSTab } from "@/components/pos/posShared";
import { newClientRequestId } from "@/lib/countQueue";
import { notify } from "@/lib/notify";
import { offlineDb } from "@/lib/offline/db";
import {
  type PreflightSaleIntentV4,
  clearPreflightSaleIntent,
  listRecoverablePreflightSaleIntents,
  markPreflightIntentLiveInMemory,
  markPreflightSaleIntentUnconfirmed,
  recordPreflightSaleIntent,
  sanitizeSaleInputForPreflightPersistence,
  unmarkPreflightIntentLiveInMemory,
} from "@/lib/offline/outbox";
import { trpc } from "@/lib/trpc";

export const AUTO_SAME_KEY_REPLAY_MAX_AGE_MS = 90_000;

/** Identifies records stranded by pre-fix 4xx rejection handling when server lookup was denied. */
export function isLegacyPost4xxStuckIntent(
  intent: Pick<PreflightSaleIntentV4, "failureReason"> | null | undefined,
): boolean {
  const reason = intent?.failureReason;
  if (!reason) return false;
  return (
    reason.includes("إثبات نتيجة الطلب الأصلي") ||
    reason.includes("لم يتأكد التزام العملية على الخادم")
  );
}

/** True only when transport dropped, timed out, or returned HTTP 5xx (ambiguous commit state). */
export function isAmbiguousPreflightTransportError(
  errData: { code?: string; httpStatus?: number } | null | undefined,
): boolean {
  const code = errData?.code;
  if (!code || code === "INTERNAL_SERVER_ERROR" || code === "TIMEOUT") {
    return true;
  }
  return errData?.httpStatus != null && errData.httpStatus >= 500;
}

/** Matches only genuine manager-override prompts (credit limit / below-cost / discount cap). */
export function isManagerApprovalPromptSaleError(
  message: string | null | undefined,
): boolean {
  if (!message) return false;
  return (
    message.includes("حدّ الائتمان") ||
    message.includes("حد الائتمان") ||
    message.includes("بأقل من التكلفة") ||
    message.includes("موافقة مدير") ||
    message.includes("اعتماد مالك او مدير") ||
    message.includes("اعتماد مالك أو مدير")
  );
}

/** Restricts silent automatic same-key replay to fresh intents (<= 90s) owned by the active cashier. */
export function shouldAutoReplayUnconfirmedIntent(params: {
  intent: PreflightSaleIntentV4;
  viewerUserId: number | null;
  nowMs?: number;
  alreadyAttempted: boolean;
}): boolean {
  const { intent, viewerUserId, nowMs = Date.now(), alreadyAttempted } = params;
  if (alreadyAttempted || viewerUserId == null) return false;
  if (Number(intent.capturedByUserId) !== Number(viewerUserId)) return false;
  if (intent.hadManagerApprovalAtSubmit) return false;
  if (isLegacyPost4xxStuckIntent(intent)) return false;
  if (
    intent.commercialPayloadUnavailable ||
    Object.keys(intent.saleInput ?? {}).length === 0
  ) {
    return false;
  }
  const createdMs = Date.parse(intent.createdAtIso);
  const baseMs = Number.isFinite(createdMs) ? createdMs : intent.updatedAtMs;
  return nowMs - baseMs <= AUTO_SAME_KEY_REPLAY_MAX_AGE_MS;
}

interface UsePOSPreflightReconciliationOptions {
  branchId: number;
  offline: boolean;
  viewerUserId: number | null;
  hasAuthenticatedUser: boolean;
  viewerCanAdminReconcile: boolean;
  isSalePending: boolean;
  utils: ReturnType<typeof trpc.useUtils>;
  setLastInv: (v: { num: string; total: number } | null) => void;
  patchTab: (tabId: number, patch: Partial<POSTab>) => void;
  setCreditPrompt: (msg: string | null | ((prev: string | null) => string | null)) => void;
  setSaleError: (msg: string | null) => void;
  releaseReservedPrintWindow: () => void;
  onTriggerSameKeyReplay: (intent: PreflightSaleIntentV4) => void;
}

/** Manages preflight v4 intent persistence, multi-tab fencing, and automatic recovery upon reconnect. */
export function usePOSPreflightReconciliation(options: UsePOSPreflightReconciliationOptions) {
  const {
    branchId,
    offline,
    viewerUserId,
    hasAuthenticatedUser,
    viewerCanAdminReconcile,
    isSalePending,
    utils,
    setLastInv,
    patchTab,
    setCreditPrompt,
    setSaleError,
    releaseReservedPrintWindow,
    onTriggerSameKeyReplay,
  } = options;

  const [unconfirmedSaleIntents, setUnconfirmedSaleIntents] = useState<PreflightSaleIntentV4[]>([]);
  const unconfirmedSaleIntent = unconfirmedSaleIntents[0] ?? null;
  const [foreignOwnerPendingCount, setForeignOwnerPendingCount] = useState(0);
  const [activeInOtherTabCount, setActiveInOtherTabCount] = useState(0);
  const [earliestOtherTabLeaseExpiryMs, setEarliestOtherTabLeaseExpiryMs] = useState<number | null>(null);
  const [verifyingRejectedCount, setVerifyingRejectedCount] = useState(0);
  const [preflightRecheckTick, setPreflightRecheckTick] = useState(0);
  const reconcilingPreflightRef = useRef(false);
  const lastPreflightAttemptMsRef = useRef(0);
  const attemptedSameKeyReplayIdsRef = useRef<Set<string>>(new Set());
  const dispatchEpochByReqIdRef = useRef<
    Map<string, { seq: number; semanticPayloadSha256?: string }>
  >(new Map());

  const isVerifyingRejection = verifyingRejectedCount > 0;
  const hasBlockingConflict =
    isVerifyingRejection ||
    unconfirmedSaleIntents.length > 0 ||
    foreignOwnerPendingCount > 0 ||
    activeInOtherTabCount > 0;

  const recordDispatchEpoch = useCallback(
    (clientRequestId: string, semanticPayloadSha256?: string) => {
      const prevSeq = dispatchEpochByReqIdRef.current.get(clientRequestId)?.seq ?? 0;
      const next = {
        seq: prevSeq + 1,
        semanticPayloadSha256: semanticPayloadSha256 || undefined,
      };
      dispatchEpochByReqIdRef.current.set(clientRequestId, next);
      return next;
    },
    [],
  );

  const getBlockingMessage = useCallback(() => {
    if (isVerifyingRejection) {
      return "يجري التحقق السريع من عدم التزام المحاولة السابقة على الخادم — انتظر لحظة ثم أعد المحاولة.";
    }
    if (activeInOtherTabCount > 0) {
      return "توجد عملية بيع قيد الإرسال حالياً في تبويب آخر على هذا المتصفح — انتظر اكتمالها أولاً.";
    }
    if (foreignOwnerPendingCount > 0) {
      return "توجد فاتورة معلّقة لموظف آخر على هذا الجهاز — سجّل دخول الموظف الأصلي أو المدير لمصالحتها أولاً.";
    }
    return "توجد فاتورة بحالة غير مؤكدة على الخادم — انتظر المصالحة التلقائية أو سيّج الإلغاء خادمياً قبل بدء بيع جديد.";
  }, [isVerifyingRejection, activeInOtherTabCount, foreignOwnerPendingCount]);

  const refreshRecoverablePreflightQueue = useCallback(async () => {
    if (viewerUserId == null) {
      setUnconfirmedSaleIntents([]);
      setForeignOwnerPendingCount(0);
      setActiveInOtherTabCount(0);
      setEarliestOtherTabLeaseExpiryMs(null);
      return;
    }
    const res = await listRecoverablePreflightSaleIntents({
      branchId,
      viewerUserId,
      viewerCanAdminReconcile,
    });
    setUnconfirmedSaleIntents(res.intents);
    setForeignOwnerPendingCount(res.foreignOwnerPendingCount);
    setActiveInOtherTabCount(res.activeInOtherTabCount);
    setEarliestOtherTabLeaseExpiryMs(res.earliestOtherTabLeaseExpiryMs ?? null);
  }, [branchId, viewerUserId, viewerCanAdminReconcile]);

  useEffect(() => {
    void refreshRecoverablePreflightQueue();
  }, [refreshRecoverablePreflightQueue]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key.startsWith("alroya.preflightIntent.v4:")) {
        void refreshRecoverablePreflightQueue();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refreshRecoverablePreflightQueue]);

  useEffect(() => {
    if (typeof window === "undefined" || activeInOtherTabCount <= 0) return;
    const waitMs =
      earliestOtherTabLeaseExpiryMs != null
        ? Math.min(15_000, Math.max(250, earliestOtherTabLeaseExpiryMs - Date.now() + 250))
        : 12_500;
    const timer = window.setTimeout(() => {
      void refreshRecoverablePreflightQueue();
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [activeInOtherTabCount, earliestOtherTabLeaseExpiryMs, refreshRecoverablePreflightQueue]);

  const resetCommittedTab = useCallback(
    (tabId: number) => {
      patchTab(tabId, {
        extraCharges: undefined,
        cart: [],
        payInput: "",
        selId: null,
        customerId: null,
        tierOverride: null,
        salesRepId: null,
        couponInput: "",
        couponCode: null,
        couponLabel: null,
        couponFreeShippingPromo: null,
        clientRequestId: newClientRequestId(),
        paymentRef: "",
        externalPayment: null,
        paymentLegs: [],
        dueDate: "",
        invoiceDiscountPct: "",
        invoiceDiscountValue: "",
        invoiceDiscountType: "percent",
        delivery: null,
      });
    },
    [patchTab],
  );

  const handleMutationSuccess = useCallback(
    async (doneReqId: string) => {
      reconcilingPreflightRef.current = false;
      attemptedSameKeyReplayIdsRef.current.delete(doneReqId);
      dispatchEpochByReqIdRef.current.delete(doneReqId);
      unmarkPreflightIntentLiveInMemory(doneReqId);
      await clearPreflightSaleIntent(doneReqId);
      await refreshRecoverablePreflightQueue();
    },
    [refreshRecoverablePreflightQueue],
  );

  const handleMutationError = useCallback(
    (params: {
      err: { data?: unknown; message: string };
      reqId: string;
      tabId?: number;
      offlineCapturable: boolean;
      captureOfflineSale: () => Promise<boolean>;
      clearPendingSaleCtx: () => void;
    }) => {
      const { err, reqId, tabId = 1, offlineCapturable, captureOfflineSale, clearPendingSaleCtx } = params;
      reconcilingPreflightRef.current = false;
      const epochEntry = dispatchEpochByReqIdRef.current.get(reqId);
      const capturedSeq = epochEntry?.seq;
      const expectedSemanticSha256 = epochEntry?.semanticPayloadSha256;
      const isCurrentDispatchEpoch = () =>
        dispatchEpochByReqIdRef.current.get(reqId)?.seq === capturedSeq;

      const errData = err.data as unknown as { code?: string; httpStatus?: number } | null | undefined;
      const code = errData?.code;
      if (isAmbiguousPreflightTransportError(errData)) {
        clearPendingSaleCtx();
        if (offlineCapturable) {
          void captureOfflineSale()
            .then(async (capturedOk) => {
              if (!isCurrentDispatchEpoch()) return;
              if (capturedOk) {
                await clearPreflightSaleIntent(reqId);
              } else {
                releaseReservedPrintWindow();
                await markPreflightSaleIntentUnconfirmed(
                  reqId,
                  "انقطع الرد من الخادم وتعذّر الحفظ المحلي دون اتصال",
                );
              }
              await refreshRecoverablePreflightQueue();
            })
            .finally(() => {
              if (isCurrentDispatchEpoch()) {
                unmarkPreflightIntentLiveInMemory(reqId);
              }
            });
          return;
        }
        unmarkPreflightIntentLiveInMemory(reqId);
        releaseReservedPrintWindow();
        void markPreflightSaleIntentUnconfirmed(
          reqId,
          "انقطع الرد من الخادم ولا تقبل هذه العملية الالتقاط دون اتصال",
        ).then(() => refreshRecoverablePreflightQueue());
        return;
      }

      releaseReservedPrintWindow();
      const isManagerPromptError = isManagerApprovalPromptSaleError(err.message);
      if (isManagerPromptError) {
        attemptedSameKeyReplayIdsRef.current.add(reqId);
        setCreditPrompt(err.message);
      } else {
        clearPendingSaleCtx();
        notify.errBig(err);
        setSaleError(err.message);
      }

      setVerifyingRejectedCount((n) => n + 1);
      void utils.offline.lookupPreflightSaleOutcome
        .fetch({
          branchId,
          clientRequestId: reqId,
          expectedSemanticSha256,
          mode: "OBSERVE",
        })
        .then(async (lookup) => {
          if (!isCurrentDispatchEpoch()) return;
          if (lookup.outcome === "COMMITTED") {
            attemptedSameKeyReplayIdsRef.current.delete(reqId);
            dispatchEpochByReqIdRef.current.delete(reqId);
            await clearPreflightSaleIntent(reqId);
            await refreshRecoverablePreflightQueue();
            setLastInv({ num: lookup.invoiceNumber, total: Number(lookup.total) });
            resetCommittedTab(tabId);
            setCreditPrompt(null);
            setSaleError(null);
            notify.ok(
              `الفاتورة ${lookup.invoiceNumber} ملتزمة مسبقاً`,
              "تأكّد الخادم من التزام الفاتورة مسبقاً ولا حاجة لإعادة الإرسال",
            );
            return;
          }
          if (lookup.outcome === "UNKNOWN_IN_FLIGHT") {
            await markPreflightSaleIntentUnconfirmed(
              reqId,
              "العملية لا تزال قيد التنفيذ على الخادم؛ انتظر التحقق التلقائي",
            );
            await refreshRecoverablePreflightQueue();
            return;
          }
          attemptedSameKeyReplayIdsRef.current.delete(reqId);
          dispatchEpochByReqIdRef.current.delete(reqId);
          await clearPreflightSaleIntent(reqId);
          patchTab(tabId, { clientRequestId: newClientRequestId() });
          await refreshRecoverablePreflightQueue();
        })
        .catch(async (lookupErr: unknown) => {
          if (!isCurrentDispatchEpoch()) return;
          const lookupErrData = (lookupErr as { data?: { code?: string; httpStatus?: number } } | null)
            ?.data;
          // Semantic CONFLICT on lookup means an older invoice with a DIFFERENT cart already used `reqId`:
          // preserve the cashier's unsold cart, clear the stale intent, and rotate `clientRequestId`.
          if (lookupErrData?.code === "CONFLICT") {
            attemptedSameKeyReplayIdsRef.current.delete(reqId);
            dispatchEpochByReqIdRef.current.delete(reqId);
            await clearPreflightSaleIntent(reqId);
            patchTab(tabId, { clientRequestId: newClientRequestId() });
          } else if (code === "CONFLICT" && isAmbiguousPreflightTransportError(lookupErrData)) {
            await markPreflightSaleIntentUnconfirmed(
              reqId,
              "تعذّر إثبات نتيجة تعارض المعرّف على الخادم؛ سيتحقق النظام تلقائياً فور استقرار الاتصال",
            );
          } else {
            attemptedSameKeyReplayIdsRef.current.delete(reqId);
            dispatchEpochByReqIdRef.current.delete(reqId);
            await clearPreflightSaleIntent(reqId);
            patchTab(tabId, { clientRequestId: newClientRequestId() });
          }
          await refreshRecoverablePreflightQueue();
        })
        .finally(() => {
          setVerifyingRejectedCount((n) => Math.max(0, n - 1));
          if (isCurrentDispatchEpoch()) {
            unmarkPreflightIntentLiveInMemory(reqId);
          }
        });
    },
    [
      branchId,
      patchTab,
      releaseReservedPrintWindow,
      refreshRecoverablePreflightQueue,
      resetCommittedTab,
      setCreditPrompt,
      setSaleError,
      setLastInv,
      utils,
    ],
  );

  const fenceAndCancelUnconfirmedIntent = useCallback(
    async (intent: PreflightSaleIntentV4) => {
      try {
        const existingOutbox = await offlineDb.outbox?.get?.(intent.clientRequestId);
        if (existingOutbox) {
          attemptedSameKeyReplayIdsRef.current.delete(intent.clientRequestId);
          dispatchEpochByReqIdRef.current.delete(intent.clientRequestId);
          await clearPreflightSaleIntent(intent.clientRequestId);
          await refreshRecoverablePreflightQueue();
          if (existingOutbox.status === "SENT") {
            notify.ok(
              `العملية مرحّلة مسبقاً — ${existingOutbox.resultInvoiceNumber ?? existingOutbox.offlineReceiptNumber}`,
              "وُجدت العملية في سجل المزامنة ولا حاجة لتسييجها.",
            );
          } else {
            notify.warn(
              `العملية محفوظة في طابور الأوفلاين (${existingOutbox.offlineReceiptNumber})`,
              "لا يجوز تسييج معرّف محفوظ أوفلاينياً؛ ستُزامَن تلقائياً أو تُعالج من درج المزامنة.",
            );
          }
          return;
        }
      } catch {
        /* ignore outbox precheck failures and defer to server lookup */
      }
      if (offline || !hasAuthenticatedUser) {
        notify.errBig("يتطلب تسييج وإلغاء الطلب غير الملتزم اتصالاً حياً بالخادم.");
        return;
      }
      try {
        const res = await utils.offline.lookupPreflightSaleOutcome.fetch({
          branchId,
          clientRequestId: intent.clientRequestId,
          expectedSemanticSha256: intent.semanticPayloadSha256 || undefined,
          mode: "FENCE_IF_UNCOMMITTED",
        });
        if (res.outcome === "COMMITTED") {
          attemptedSameKeyReplayIdsRef.current.delete(intent.clientRequestId);
          dispatchEpochByReqIdRef.current.delete(intent.clientRequestId);
          await clearPreflightSaleIntent(intent.clientRequestId);
          await refreshRecoverablePreflightQueue();
          setLastInv({ num: res.invoiceNumber, total: Number(res.total) });
          resetCommittedTab(intent.tabId);
          notify.ok(
            `الفاتورة ملتزمة فعلياً — ${res.invoiceNumber}`,
            "كانت الفاتورة قد التزمت على الخادم مسبقاً؛ تمت المصالحة دون تكرار.",
          );
          return;
        }
        if (res.outcome === "FENCED_NOT_COMMITTED") {
          attemptedSameKeyReplayIdsRef.current.delete(intent.clientRequestId);
          dispatchEpochByReqIdRef.current.delete(intent.clientRequestId);
          await clearPreflightSaleIntent(intent.clientRequestId);
          await refreshRecoverablePreflightQueue();
          patchTab(intent.tabId, { clientRequestId: newClientRequestId() });
          notify.ok(
            "تم تسييج وإلغاء المعرّف المعلّق خادمياً",
            "ثبّت الخادم حاجز منع التنفيذ المتأخر لهذا المعرّف ويمكنك المتابعة بأمان.",
          );
          return;
        }
        notify.warn(
          "العملية قيد التنفيذ حالياً على الخادم",
          "رفض الخادم التسييج لأن الطلب لا يزال قيد التنفيذ؛ انتظر لحظات ثم أعد التحقق.",
        );
      } catch (err) {
        notify.errBig(err);
      }
    },
    [offline, hasAuthenticatedUser, utils, branchId, refreshRecoverablePreflightQueue, setLastInv, patchTab, resetCommittedTab],
  );

  const replayUnconfirmedIntentManually = useCallback(
    (intent: PreflightSaleIntentV4) => {
      if (offline || !hasAuthenticatedUser || isSalePending || isVerifyingRejection) return;
      if (
        viewerUserId == null ||
        Number(intent.capturedByUserId) !== Number(viewerUserId) ||
        intent.hadManagerApprovalAtSubmit ||
        intent.commercialPayloadUnavailable ||
        Object.keys(intent.saleInput ?? {}).length === 0
      ) {
        return;
      }
      attemptedSameKeyReplayIdsRef.current.add(intent.clientRequestId);
      recordDispatchEpoch(intent.clientRequestId, intent.semanticPayloadSha256);
      markPreflightIntentLiveInMemory(intent.clientRequestId);
      onTriggerSameKeyReplay(intent);
    },
    [
      offline,
      hasAuthenticatedUser,
      isSalePending,
      isVerifyingRejection,
      viewerUserId,
      recordDispatchEpoch,
      onTriggerSameKeyReplay,
    ],
  );

  useEffect(() => {
    if (
      offline ||
      !hasAuthenticatedUser ||
      !unconfirmedSaleIntent ||
      isSalePending ||
      isVerifyingRejection ||
      reconcilingPreflightRef.current
    ) {
      return;
    }
    const elapsedMs = Date.now() - lastPreflightAttemptMsRef.current;
    const delayMs = elapsedMs >= 1500 ? 0 : 1500 - elapsedMs;
    const timer = window.setTimeout(() => {
      if (reconcilingPreflightRef.current || isSalePending || isVerifyingRejection) return;
      reconcilingPreflightRef.current = true;
      lastPreflightAttemptMsRef.current = Date.now();
      void (async () => {
        try {
          const lookup = await utils.offline.lookupPreflightSaleOutcome.fetch({
            branchId,
            clientRequestId: unconfirmedSaleIntent.clientRequestId,
            expectedSemanticSha256: unconfirmedSaleIntent.semanticPayloadSha256 || undefined,
            mode: "OBSERVE",
          });
          if (lookup.outcome === "COMMITTED") {
            attemptedSameKeyReplayIdsRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            dispatchEpochByReqIdRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            await clearPreflightSaleIntent(unconfirmedSaleIntent.clientRequestId);
            await refreshRecoverablePreflightQueue();
            setLastInv({ num: lookup.invoiceNumber, total: Number(lookup.total) });
            resetCommittedTab(unconfirmedSaleIntent.tabId);
            notify.ok(
              `تمت مصالحة الفاتورة المعلّقة — ${lookup.invoiceNumber}`,
              "ثبت التزام الفاتورة على الخادم مسبقاً دون تكرار",
            );
            return;
          }
          if (lookup.outcome === "FENCED_NOT_COMMITTED") {
            attemptedSameKeyReplayIdsRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            dispatchEpochByReqIdRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            await clearPreflightSaleIntent(unconfirmedSaleIntent.clientRequestId);
            await refreshRecoverablePreflightQueue();
            patchTab(unconfirmedSaleIntent.tabId, { clientRequestId: newClientRequestId() });
            return;
          }
          if (lookup.outcome === "UNKNOWN_IN_FLIGHT") {
            window.setTimeout(() => setPreflightRecheckTick((n) => n + 1), 1500);
            return;
          }

          if (isLegacyPost4xxStuckIntent(unconfirmedSaleIntent)) {
            if (unconfirmedSaleIntent.semanticPayloadSha256) {
              const fenced = await utils.offline.lookupPreflightSaleOutcome.fetch({
                branchId,
                clientRequestId: unconfirmedSaleIntent.clientRequestId,
                expectedSemanticSha256: unconfirmedSaleIntent.semanticPayloadSha256,
                mode: "FENCE_IF_UNCOMMITTED",
              });
              if (fenced.outcome === "COMMITTED") {
                attemptedSameKeyReplayIdsRef.current.delete(unconfirmedSaleIntent.clientRequestId);
                dispatchEpochByReqIdRef.current.delete(unconfirmedSaleIntent.clientRequestId);
                await clearPreflightSaleIntent(unconfirmedSaleIntent.clientRequestId);
                await refreshRecoverablePreflightQueue();
                setLastInv({ num: fenced.invoiceNumber, total: Number(fenced.total) });
                resetCommittedTab(unconfirmedSaleIntent.tabId);
                notify.ok(
                  `تمت مصالحة الفاتورة المعلّقة — ${fenced.invoiceNumber}`,
                  "ثبت التزام الفاتورة على الخادم مسبقاً دون تكرار",
                );
                return;
              }
              if (fenced.outcome === "UNKNOWN_IN_FLIGHT") {
                window.setTimeout(() => setPreflightRecheckTick((n) => n + 1), 1500);
                return;
              }
            }
            attemptedSameKeyReplayIdsRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            dispatchEpochByReqIdRef.current.delete(unconfirmedSaleIntent.clientRequestId);
            await clearPreflightSaleIntent(unconfirmedSaleIntent.clientRequestId);
            await refreshRecoverablePreflightQueue();
            patchTab(unconfirmedSaleIntent.tabId, { clientRequestId: newClientRequestId() });
            return;
          }

          if (
            shouldAutoReplayUnconfirmedIntent({
              intent: unconfirmedSaleIntent,
              viewerUserId,
              alreadyAttempted: attemptedSameKeyReplayIdsRef.current.has(
                unconfirmedSaleIntent.clientRequestId,
              ),
            })
          ) {
            attemptedSameKeyReplayIdsRef.current.add(unconfirmedSaleIntent.clientRequestId);
            recordDispatchEpoch(
              unconfirmedSaleIntent.clientRequestId,
              unconfirmedSaleIntent.semanticPayloadSha256,
            );
            markPreflightIntentLiveInMemory(unconfirmedSaleIntent.clientRequestId);
            onTriggerSameKeyReplay(unconfirmedSaleIntent);
            return;
          }
          const sameOwner =
            viewerUserId != null &&
            Number(unconfirmedSaleIntent.capturedByUserId) === Number(viewerUserId);
          if (sameOwner && unconfirmedSaleIntent.hadManagerApprovalAtSubmit) {
            patchTab(unconfirmedSaleIntent.tabId, {
              clientRequestId: unconfirmedSaleIntent.clientRequestId,
            });
            setCreditPrompt((prev) =>
              prev ??
              "لم يُعثر على التزام سابق لهذه الفاتورة بعد؛ أدخل موافقة المدير الحية لإتمامها بنفس المعرّف الأصلي أو استخدم زر التسييج والإلغاء الخادمي.",
            );
          }
        } catch {
          /* retry on next connectivity/focus/state transition */
        } finally {
          reconcilingPreflightRef.current = false;
        }
      })();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    offline,
    hasAuthenticatedUser,
    viewerUserId,
    unconfirmedSaleIntent,
    isSalePending,
    isVerifyingRejection,
    branchId,
    utils,
    refreshRecoverablePreflightQueue,
    preflightRecheckTick,
    setLastInv,
    patchTab,
    resetCommittedTab,
    recordDispatchEpoch,
    setCreditPrompt,
    onTriggerSameKeyReplay,
  ]);

  const recordAndDispatchPreflightSale = useCallback(
    async (params: {
      clientRequestId: string;
      tabId: number;
      shiftId: number;
      total: string;
      saleInput: Record<string, unknown>;
      receiptContext?: Record<string, unknown> | null;
      onPersistFailed: () => void;
      dispatch: () => void;
    }) => {
      const { semanticPayloadSha256 } = await sanitizeSaleInputForPreflightPersistence(
        params.saleInput,
      );
      const persisted = await recordPreflightSaleIntent({
        clientRequestId: params.clientRequestId,
        tabId: params.tabId,
        branchId,
        shiftId: params.shiftId,
        capturedByUserId: Number(viewerUserId ?? 0),
        total: params.total,
        saleInput: params.saleInput,
        receiptContext: params.receiptContext ?? null,
      });
      if (!persisted) {
        params.onPersistFailed();
        const msg =
          "تعذّر حفظ نية البيع بأمان قبل الإرسال — رُفض إرسال العملية لمنع تكرار الفاتورة عند انقطاع الاتصال.";
        notify.errBig(msg);
        setSaleError(msg);
        return false;
      }
      recordDispatchEpoch(params.clientRequestId, semanticPayloadSha256);
      markPreflightIntentLiveInMemory(params.clientRequestId);
      params.dispatch();
      return true;
    },
    [branchId, viewerUserId, recordDispatchEpoch, setSaleError],
  );

  const canReplayPrimaryIntent = Boolean(
    !offline &&
      hasAuthenticatedUser &&
      !isSalePending &&
      !isVerifyingRejection &&
      unconfirmedSaleIntent &&
      viewerUserId != null &&
      Number(unconfirmedSaleIntent.capturedByUserId) === Number(viewerUserId) &&
      !unconfirmedSaleIntent.hadManagerApprovalAtSubmit &&
      !unconfirmedSaleIntent.commercialPayloadUnavailable &&
      Object.keys(unconfirmedSaleIntent.saleInput ?? {}).length > 0,
  );

  return {
    unconfirmedSaleIntents,
    unconfirmedSaleIntent,
    foreignOwnerPendingCount,
    activeInOtherTabCount,
    isVerifyingRejection,
    hasBlockingConflict,
    canReplayPrimaryIntent,
    getBlockingMessage,
    fenceAndCancelUnconfirmedIntent,
    replayUnconfirmedIntentManually,
    handleMutationSuccess,
    handleMutationError,
    recordAndDispatchPreflightSale,
  };
}
