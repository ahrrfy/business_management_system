import type { QueryClient } from "@tanstack/react-query";
import {
  loadStudioDraftIdentity,
  purgeAllStudioDrafts,
  type StudioDraftIdentity,
} from "@/lib/productStudio/studioDrafts";
import { sameStudioTenantScope, type StudioTenantScope } from "@/lib/productStudio/studioTenantScope";
import { pauseGlobalQuranAudio } from "@/components/quran/QuranAudioContext";
import { clearNotificationBadge } from "@/lib/push";
import { markReceptionWorkspaceBoundaryBlocked, purgeReceptionWorkspaceSnapshots } from "@/lib/receptionWorkspaceState";
import { offlineDb, setMeta } from "./db";
import {
  PREFLIGHT_INTENTS_META_KEY,
  PREFLIGHT_INTENT_IDB_KEY_PREFIX,
  clearActiveOfflineCaptureGrant,
} from "./outbox";
import { setCountQueueActorScope } from "@/lib/countQueue";
import { lockOfflineSession } from "./pinLock";
import { clearAllCaptureDraftQueues } from "@/lib/productStudio/studioCaptureDraftStore";

const FINANCIAL_INTENT_KEY_PREFIX = "financial-intent:v1:";

type SessionBoundaryDependencies = {
  loadStudioIdentity: () => Promise<StudioDraftIdentity | null>;
  purgeStudioDrafts: () => Promise<void>;
  purgeReceptionSnapshots: () => void | Promise<void>;
};

const studioDraftDependencies: SessionBoundaryDependencies = {
  loadStudioIdentity: loadStudioDraftIdentity,
  purgeStudioDrafts: purgeAllStudioDrafts,
  purgeReceptionSnapshots: () => {
    if (typeof window === "undefined") return;
    try { purgeReceptionWorkspaceSnapshots(window.sessionStorage); } catch { markReceptionWorkspaceBoundaryBlocked(); }
  },
};

/**
 * A browser tab can authenticate several employees over its lifetime. Query keys
 * intentionally omit the user id because the server derives it from the cookie,
 * so cached operational data must not survive an identity boundary.
 */
export async function resetSessionQueryCache(
  queryClient: QueryClient,
): Promise<void> {
  lockOfflineSession();
  await clearActiveOfflineCaptureGrant("reset_session_query_cache");
  await setMeta("lastOpenShift", "");
  await queryClient.cancelQueries();
  queryClient.removeQueries();
}

export function purgeRecipeClipboard(): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith("alroya_recipe_clipboard") || key === "alroya_recipe_clipboard_v1")) {
        localStorage.removeItem(key);
      }
    }
  } catch {}
}

/** يحافظ على مسودات النطاق نفسه فقط؛ الشركة والمستخدم معاً هما حد الهوية. */
export async function resetSessionForLogin(
  queryClient: QueryClient,
  nextScope: StudioTenantScope,
  dependencies: SessionBoundaryDependencies = studioDraftDependencies,
): Promise<void> {
  setCountQueueActorScope(nextScope.userId);
  await resetSessionQueryCache(queryClient);
  await Promise.resolve().then(() => dependencies.purgeReceptionSnapshots()).catch(() => undefined);
  const previousIdentity = await dependencies.loadStudioIdentity().catch(() => null);
  if (!sameStudioTenantScope(previousIdentity, nextScope)) {
    await dependencies.purgeStudioDrafts().catch(() => undefined);
    await clearAllCaptureDraftQueues().catch(() => undefined);
    purgeRecipeClipboard();
  }
}

function isMissingIndexedDbError(err: unknown): boolean {
  const candidate = err as {
    name?: string;
    message?: string;
    inner?: { name?: string; message?: string } | null;
    cause?: { name?: string; message?: string } | null;
  } | null;
  return (
    candidate?.name === "MissingAPIError" ||
    candidate?.inner?.name === "MissingAPIError" ||
    candidate?.cause?.name === "MissingAPIError" ||
    Boolean(candidate?.message?.includes("MissingAPIError")) ||
    Boolean(candidate?.message?.includes("IndexedDB API missing")) ||
    Boolean(candidate?.inner?.message?.includes("IndexedDB API missing")) ||
    Boolean(candidate?.cause?.message?.includes("IndexedDB API missing"))
  );
}

export function purgeLogoutBrowserArtifacts(): void {
  setCountQueueActorScope(null);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.clear?.();
  } catch {}
  if (typeof localStorage === "undefined") return;
  try {
    const preservedFinancialEntries: Array<[string, string]> = [];
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key.startsWith(FINANCIAL_INTENT_KEY_PREFIX)) {
        const val = localStorage.getItem(key);
        if (val != null) preservedFinancialEntries.push([key, val]);
        continue;
      }
      if (key.startsWith("alroya.posTabs.v2") || key === "barcodeLabels.queue.v1") {
        localStorage.removeItem(key);
      }
    }
    for (const [k, v] of preservedFinancialEntries) {
      if (localStorage.getItem(k) == null) localStorage.setItem(k, v);
    }
  } catch {}
}

/** تسجيل الخروج الصريح حد أمنيّ يمحو كل المسودات والهوية المحلية ويوقف الصوت. */
export async function resetSessionForLogout(
  queryClient: QueryClient,
  dependencies: SessionBoundaryDependencies = studioDraftDependencies,
): Promise<void> {
  pauseGlobalQuranAudio();
  void clearNotificationBadge();
  lockOfflineSession();
  purgeRecipeClipboard();
  purgeLogoutBrowserArtifacts();
  await clearAllCaptureDraftQueues().catch(() => undefined);
  await resetSessionQueryCache(queryClient);
  await Promise.resolve().then(() => dependencies.purgeReceptionSnapshots()).catch(() => undefined);
  try {
    await dependencies.purgeStudioDrafts();
  } catch (err) {
    if (!isMissingIndexedDbError(err)) {
      await dependencies.purgeStudioDrafts();
    }
  }
  const PRESERVED_DEVICE_META_KEYS = [
    "offlineSaleEnabled",
    "storagePersisted",
    "deviceCode",
    "legacyDeviceCode",
    "offlineReceiptSeq",
    PREFLIGHT_INTENTS_META_KEY,
  ];
  const clearTasks: Array<() => Promise<unknown>> = [
    () => offlineDb.profile.clear(),
    () => offlineDb.catalog.clear(),
    async () => {
      const allMeta =
        typeof offlineDb.meta.toArray === "function"
          ? await offlineDb.meta.toArray().catch(() => [])
          : [];
      const extraPreserved = allMeta
        .filter(
          (r) =>
            typeof r?.key === "string" &&
            (r.key.startsWith(PREFLIGHT_INTENT_IDB_KEY_PREFIX) ||
              r.key.startsWith(FINANCIAL_INTENT_KEY_PREFIX)),
        )
        .map((r) => r.key);
      return offlineDb.meta
        .where("key")
        .noneOf([...PRESERVED_DEVICE_META_KEYS, ...extraPreserved])
        .delete();
    },
    () => offlineDb.customers.clear(),
    () => offlineDb.stock.clear(),
  ];
  const firstPass = await Promise.allSettled(
    clearTasks.map((fn) => Promise.resolve().then(fn)),
  );
  const failedTasks = clearTasks.filter((_, idx) => {
    const res = firstPass[idx];
    return res.status === "rejected" && !isMissingIndexedDbError(res.reason);
  });
  if (failedTasks.length > 0) {
    const retryPass = await Promise.allSettled(
      failedTasks.map((fn) => Promise.resolve().then(fn)),
    );
    const firstRetryFailure = retryPass.find(
      (res): res is PromiseRejectedResult =>
        res.status === "rejected" && !isMissingIndexedDbError(res.reason),
    );
    if (firstRetryFailure) {
      throw firstRetryFailure.reason;
    }
  }
}
