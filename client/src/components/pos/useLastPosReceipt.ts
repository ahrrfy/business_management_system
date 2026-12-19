import { useCallback, useEffect, useState, type SetStateAction } from "react";
import type { Receipt } from "./posShared";

export interface LastInvoiceBadge {
  num: string;
  total: number;
}

interface PersistedPosReceiptState {
  lastInv: LastInvoiceBadge | null;
  lastReceipt: Receipt | null;
  savedAt: number;
}

interface ScopedPosReceiptState {
  key: string;
  lastInv: LastInvoiceBadge | null;
  lastReceipt: Receipt | null;
}

const MAX_AGE_MS = 18 * 60 * 60 * 1000; // 18 hours (shift lifespan)

function readPersisted(storageKey: string): PersistedPosReceiptState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedPosReceiptState;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.savedAt === "number" && Date.now() - parsed.savedAt > MAX_AGE_MS) {
      window.sessionStorage.removeItem(storageKey);
      return null;
    }
    return {
      lastInv:
        parsed.lastInv && typeof parsed.lastInv.num === "string"
          ? { num: parsed.lastInv.num, total: Number(parsed.lastInv.total || 0) }
          : null,
      lastReceipt: parsed.lastReceipt && typeof parsed.lastReceipt === "object" ? parsed.lastReceipt : null,
      savedAt: parsed.savedAt || Date.now(),
    };
  } catch {
    return null;
  }
}

export function useLastPosReceipt({
  storageKey,
  receipt,
  onReprint,
}: {
  storageKey: string;
  receipt: Receipt | null;
  onReprint: (rec: Receipt) => void;
}) {
  const [state, setState] = useState<ScopedPosReceiptState>(() => {
    const persisted = readPersisted(storageKey);
    return {
      key: storageKey,
      lastInv: persisted?.lastInv ?? null,
      lastReceipt: persisted?.lastReceipt ?? null,
    };
  });

  useEffect(() => {
    setState((prev) => {
      if (prev.key === storageKey) return prev;
      const persisted = readPersisted(storageKey);
      return {
        key: storageKey,
        lastInv: persisted?.lastInv ?? null,
        lastReceipt: persisted?.lastReceipt ?? null,
      };
    });
  }, [storageKey]);

  const setLastInv = useCallback(
    (next: SetStateAction<LastInvoiceBadge | null>) => {
      setState((prev) => {
        const currentInv = prev.key === storageKey ? prev.lastInv : null;
        const resolved = typeof next === "function" ? next(currentInv) : next;
        return {
          key: storageKey,
          lastInv: resolved,
          lastReceipt: prev.key === storageKey ? prev.lastReceipt : null,
        };
      });
    },
    [storageKey],
  );

  useEffect(() => {
    if (receipt) {
      setState((prev) => ({
        key: storageKey,
        lastInv: prev.key === storageKey ? prev.lastInv : null,
        lastReceipt: receipt,
      }));
    }
  }, [receipt, storageKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (state.key !== storageKey) return;
    if (!state.lastInv && !state.lastReceipt) return;
    try {
      const payload: PersistedPosReceiptState = {
        lastInv: state.lastInv,
        lastReceipt: state.lastReceipt,
        savedAt: Date.now(),
      };
      window.sessionStorage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      /* ignore quota/security errors */
    }
  }, [storageKey, state]);

  const lastInv = state.key === storageKey ? state.lastInv : null;
  const scopedLastReceipt = state.key === storageKey ? state.lastReceipt : null;
  const effectiveReceipt = receipt ?? scopedLastReceipt;
  const reprintLast = useCallback(() => {
    const target = receipt ?? scopedLastReceipt;
    if (target) onReprint(target);
  }, [receipt, scopedLastReceipt, onReprint]);

  return {
    lastInv,
    setLastInv,
    lastReceipt: effectiveReceipt,
    canReprintLast: Boolean(effectiveReceipt),
    reprintLast,
  };
}
