import { useCallback, useEffect, useState } from "react";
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
  const [lastInv, setLastInv] = useState<LastInvoiceBadge | null>(() => readPersisted(storageKey)?.lastInv ?? null);
  const [lastReceipt, setLastReceipt] = useState<Receipt | null>(() => readPersisted(storageKey)?.lastReceipt ?? null);

  useEffect(() => {
    const persisted = readPersisted(storageKey);
    setLastInv(persisted?.lastInv ?? null);
    setLastReceipt(persisted?.lastReceipt ?? null);
  }, [storageKey]);

  useEffect(() => {
    if (receipt) {
      setLastReceipt(receipt);
    }
  }, [receipt]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!lastInv && !lastReceipt) return;
    try {
      const payload: PersistedPosReceiptState = {
        lastInv,
        lastReceipt,
        savedAt: Date.now(),
      };
      window.sessionStorage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      /* ignore quota/security errors */
    }
  }, [storageKey, lastInv, lastReceipt]);

  const effectiveReceipt = receipt ?? lastReceipt;
  const reprintLast = useCallback(() => {
    const target = receipt ?? lastReceipt;
    if (target) onReprint(target);
  }, [receipt, lastReceipt, onReprint]);

  return {
    lastInv,
    setLastInv,
    lastReceipt: effectiveReceipt,
    canReprintLast: Boolean(effectiveReceipt),
    reprintLast,
  };
}
