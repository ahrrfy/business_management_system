import { useEffect } from "react";
import { offlineDb } from "@/lib/offline/db";

export const CAPTURE_DRAFT_KEY_PREFIX = "studioCaptureDraftQueue:v1:";
export const CAPTURE_DRAFT_TTL_MS = 24 * 60 * 60 * 1_000;

export interface PersistedStudioCaptureItem {
  id: string;
  processedDataUrl: string;
  originalDataUrl?: string;
  sizeKB: number;
  capturedVariantId?: number | null;
  capturedBarcode?: string | null;
  aiEnhancedDataUrl: string | null;
  aiEnhancedSizeKB: number | null;
  removebgDataUrl: string | null;
  removebgSizeKB: number | null;
  fallbackApplied: boolean;
  previewMode: "AI" | "REMOVEBG" | "ORIGINAL";
}

export interface PersistedStudioCaptureDraft {
  userId: number;
  productId: number;
  productName: string;
  variantId: number | null;
  barcode: string | null;
  selectedAction: "ADD" | "REPLACE" | null;
  replaceTargetImageId: number | null;
  activeQueueIndex: number;
  items: PersistedStudioCaptureItem[];
  savedAt: number;
}

const memoryFallbackStore = new Map<string, string>();

function draftKeyForUser(userId: number): string {
  return `${CAPTURE_DRAFT_KEY_PREFIX}${userId}`;
}

export async function saveCaptureDraftQueue(
  userId: number,
  draft: Omit<PersistedStudioCaptureDraft, "userId" | "savedAt">,
): Promise<void> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return;
  if (!draft.items || draft.items.length === 0) {
    await clearCaptureDraftQueue(userId);
    return;
  }
  const key = draftKeyForUser(userId);
  const payload: PersistedStudioCaptureDraft = {
    ...draft,
    userId,
    savedAt: Date.now(),
  };
  const serialized = JSON.stringify(payload);
  memoryFallbackStore.set(key, serialized);
  try {
    await offlineDb.meta.put({ key, value: serialized });
  } catch {
    // في بيئات الاختبار غير المزودة بـ IndexedDB نكتفي بالذاكرة المحلية المعزولة
  }
}

export async function loadCaptureDraftQueue(
  userId: number,
  now = Date.now(),
): Promise<PersistedStudioCaptureDraft | null> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  const key = draftKeyForUser(userId);
  let raw: string | undefined;
  try {
    const row = await offlineDb.meta.get(key);
    raw = row?.value;
  } catch {
    raw = undefined;
  }
  if (!raw) {
    raw = memoryFallbackStore.get(key);
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedStudioCaptureDraft;
    if (
      !parsed ||
      parsed.userId !== userId ||
      !Number.isSafeInteger(parsed.productId) ||
      !Array.isArray(parsed.items) ||
      parsed.items.length === 0 ||
      typeof parsed.savedAt !== "number" ||
      now - parsed.savedAt > CAPTURE_DRAFT_TTL_MS
    ) {
      await clearCaptureDraftQueue(userId);
      return null;
    }
    return parsed;
  } catch {
    await clearCaptureDraftQueue(userId);
    return null;
  }
}

export async function clearCaptureDraftQueue(userId: number): Promise<void> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return;
  const key = draftKeyForUser(userId);
  memoryFallbackStore.delete(key);
  try {
    await offlineDb.meta.delete(key);
  } catch {
    // ignore missing IndexedDB
  }
}

export async function clearAllCaptureDraftQueues(): Promise<void> {
  for (const key of Array.from(memoryFallbackStore.keys())) {
    if (key.startsWith(CAPTURE_DRAFT_KEY_PREFIX)) {
      memoryFallbackStore.delete(key);
    }
  }
  try {
    const allRows =
      typeof offlineDb.meta.toArray === "function"
        ? await offlineDb.meta.toArray().catch(() => [])
        : [];
    const matchingKeys = allRows
      .filter((r) => typeof r?.key === "string" && r.key.startsWith(CAPTURE_DRAFT_KEY_PREFIX))
      .map((r) => r.key);
    if (matchingKeys.length > 0) {
      await offlineDb.meta.bulkDelete(matchingKeys);
    }
  } catch {
    // ignore missing IndexedDB
  }
}

type ScreenWakeLockSentinel = {
  released?: boolean;
  release: () => Promise<void>;
};

export function useStudioScreenWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof navigator === "undefined") return;
    const wakeLockApi = (
      navigator as Navigator & {
        wakeLock?: { request?: (type: "screen") => Promise<ScreenWakeLockSentinel> };
      }
    ).wakeLock;
    if (!wakeLockApi || typeof wakeLockApi.request !== "function") return;

    let disposed = false;
    let sentinel: ScreenWakeLockSentinel | null = null;

    const acquire = async () => {
      if (disposed || (typeof document !== "undefined" && document.visibilityState !== "visible")) {
        return;
      }
      try {
        sentinel = await wakeLockApi.request!("screen");
      } catch {
        sentinel = null;
      }
    };

    const handleVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void acquire();
      }
    };

    void acquire();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }

    return () => {
      disposed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => undefined);
      }
    };
  }, [active]);
}
