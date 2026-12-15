import { D } from "../../money";
import { offlineDb, type OfflineOutboxKind } from "../db";
import { bytesToHexLocal } from "../outboxAad";
import {
  OFFLINE_CACHE_MAX_AGE_MS,
  type OfflinePayload,
} from "../outboxTypes";

export * from "../outboxTypes";

export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const SERVER_ERROR_MAX_ATTEMPTS = 5;
export const SENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SENDING_LEASE_MS = 5 * 60 * 1000;

export const OFFLINE_SALE_FLAG_KEY = "offlineSaleEnabled";
export const DEVICE_CODE_KEY = "deviceCode";
export const RECEIPT_SEQ_KEY = "offlineReceiptSeq";
export const DEVICE_CODE_BYTES = 8;
export const LEGACY_SHORT_HEX_DEVICE_RE = /^[0-9a-f]{4,8}$/i;
export const UPGRADED_DEVICE_CODE_RE =
  /^(?:[0-9a-f]{16}|[0-9a-f]{4,8}-[0-9a-f]{12}|[A-Za-z0-9_-]{9,24})$/i;
export const VALID_STORED_SEQ_RE = /^[1-9]\d*$/;

export interface ReplayResult {
  invoiceId: number;
  invoiceNumber: string;
  idempotentReplay?: boolean;
}

export interface ReplayArgs {
  payload: OfflinePayload;
  capturedAt: string;
  offlineReceiptNumber: string;
  deviceId: string;
  capturedByUserId?: number | null;
  capturedShiftId?: number | null;
  captureProof?: string | null;
  keyId?: string | null;
  grantId?: string | null;
  grantIssuedAtMs?: number | null;
  grantExpiresAtMs?: number | null;
  grantToken?: string | null;
}

export type ReplaySaleApi = (args: ReplayArgs) => Promise<ReplayResult>;
export type ReplayApiMap = Partial<Record<OfflineOutboxKind, ReplaySaleApi>>;

export interface OutboxSummary {
  queued: number;
  parked: number;
  sentRecent: number;
  queuedTotal: number;
  flushing: boolean;
  needsLogin: boolean;
  readError?: string;
}

export type ShiftOutboxSummary =
  | {
      status: "ok";
      queued: number;
      queuedTotal: number;
      unreadableCount: number;
    }
  | {
      status: "error";
      queued: 0;
      queuedTotal: 0;
      unreadableCount: number;
      error: string;
    };

export type ReissueFencedSaleResult =
  | {
      status: "POSTED" | "ALREADY_COMMITTED";
      invoiceId: number;
      invoiceNumber: string;
      message?: string;
    }
  | { status: "CAPTURED_IN_RECOVERY"; message: string };

export type DismissParkedResult =
  | {
      status: "ALREADY_COMMITTED";
      invoiceId: number;
      invoiceNumber: string;
      message?: string;
    }
  | { status: "SERVER_DISCARDED" | "DISMISSED"; message?: string };

export interface FlushState {
  flushing: boolean;
  backoffUntil: number;
  backoffMs: number;
  needsLogin: boolean;
}

export const flushState: FlushState = {
  flushing: false,
  backoffUntil: 0,
  backoffMs: BACKOFF_MIN_MS,
  needsLogin: false,
};

export function outboxNeedsLogin(): boolean {
  return flushState.needsLogin;
}

type OutboxListener = () => void;
const listeners = new Set<OutboxListener>();

export function subscribeOutbox(cb: OutboxListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function notifyOutboxChanged(): void {
  listeners.forEach((cb) => cb());
}

export function generateRandomHexId(byteLen = 16): string {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error(
      "WebCrypto getRandomValues is required for secure offline identifiers",
    );
  }
  const buf = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHexLocal(buf);
}

export function validatedTotal(value: string | number, allowZero = false) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error("Invalid offline total");
  }
  const format = allowZero ? /^\d+(?:\.\d+)?$/ : /^\d+(?:\.\d{1,2})?$/;
  if (typeof value === "string" && !format.test(value)) {
    throw new Error("Invalid offline total");
  }
  const total = D(value);
  if (!total.isFinite() || total.lt(0) || (!allowZero && total.isZero())) {
    throw new Error("Invalid offline total");
  }
  if (!allowZero && total.decimalPlaces() > 2) {
    throw new Error("Invalid offline total precision");
  }
  return total;
}

export async function unresolvedIncomingTotal() {
  const items = await offlineDb.outbox
    .where("status")
    .anyOf("QUEUED", "SENDING", "PARKED")
    .toArray();
  return items.reduce(
    (sum, item) =>
      item.kind === "RETURN" ? sum : sum.plus(validatedTotal(item.total, true)),
    D(0),
  );
}

export async function queuedTotalIQD(): Promise<number> {
  try {
    return (await unresolvedIncomingTotal()).toNumber();
  } catch {
    return Infinity;
  }
}

export function isCatalogFresh(lastSync: string | null): boolean {
  if (!lastSync) return false;
  const age = Date.now() - new Date(lastSync).getTime();
  return Number.isFinite(age) && age >= 0 && age <= OFFLINE_CACHE_MAX_AGE_MS;
}
