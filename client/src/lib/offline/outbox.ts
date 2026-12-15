/**
 * طابور المبيعات الأوفلاينية — برميل إعادة التصدير الموحّد لوحدات `outbox/`.
 */
export * from "./outboxTypes";

export {
  outboxNeedsLogin,
  queuedTotalIQD,
  subscribeOutbox,
  type DismissParkedResult,
  type OutboxSummary,
  type ShiftOutboxSummary,
  type ReissueFencedSaleResult,
  type ReplayApiMap,
  type ReplayArgs,
  type ReplayResult,
  type ReplaySaleApi,
} from "./outbox/typesAndConstants";

export {
  clearActiveOfflineCaptureGrant,
  setActiveOfflineCaptureGrant,
} from "./outbox/captureGrants";

export {
  auditPreUpgradeOfflineOutbox,
  clearPreflightSaleIntent,
  getTabInstanceId,
  isPreflightIntentCleared,
  isPreflightIntentLiveInMemory,
  listRecoverablePreflightSaleIntents,
  listUnconfirmedPreflightSaleIntents,
  markPreflightIntentLiveInMemory,
  markPreflightSaleIntentUnconfirmed,
  recordPreflightSaleIntent,
  renewLivePreflightIntentLease,
  sanitizeSaleInputForPreflightPersistence,
  setSimulatedTabInstanceIdForTest,
  simulateBrowserReloadResetInMemoryPreflightSet,
  unmarkPreflightIntentLiveInMemory,
} from "./outbox/preflightIntents";

export {
  allocateOfflineReceiptNumber,
  assertCanCapture,
  enqueueOfflineItem,
  enqueueOfflineReturn,
  enqueueOfflineSale,
  getDeviceCode,
  isOfflineSaleEnabled,
  readItemPayload,
  setOfflineSaleEnabled,
} from "./outbox/encryptedStorage";

export {
  dismissParkedOutboxItemClient,
  flushOutbox,
  isFencedParkedError,
  listOutboxItems,
  markOutboxItemSent,
  replayDelegatedQueuedItem,
  readOutboxSummary,
  readShiftOutboxSummary,
  reissueParkedSaleItem,
  removeResolvedOutboxItem,
  replayParkedWithApproval,
  requeueParkedItem,
} from "./outbox/replayEngine";
