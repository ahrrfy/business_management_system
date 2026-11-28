/**
 * countQueue — طابور أوفلاين لِعدّات بوابة الجرد العامة (CountPortal).
 *
 * المخزن: localStorage بمفتاح `countq_<sessionCode>` — يصمد على إغلاق المتصفح
 * وانقطاع الكهرباء (شبكة المخزن الخلفي ضعيفة). كل عنصر يحمل `clientRequestId`
 * ثابتاً يولَّد مرة واحدة لحظة العدّ، فإعادة الإرسال idempotent على الخادم
 * (قيد UNIQUE(sessionId, clientRequestId) في stocktakeCounts) — التكرار آمن دائماً.
 *
 * كل الدوال آمنة الفشل (try/catch حول localStorage): وضع التصفح الخاص أو امتلاء
 * الحصة لا يرمي أبداً — `enqueue` تُرجع false فتتعامل الواجهة بأدب.
 */

export interface QueuedCount {
  /** معرّف idempotency — يولَّد عند العدّ ويثبت عبر كل محاولات المزامنة. */
  clientRequestId: string;
  variantId: number;
  /** الكمية بالوحدة الأساس (عدد صحيح ≥ 0). */
  qty: number;
  /** تفصيل الوحدات JSON مثل {"كرتون":2,"قطعة":5} — للتدقيق (≤ 500 حرف). */
  unitBreakdown?: string;
  /** طريقة إدخال العدّة (نسبٌ يُدقَّق) — تُحفظ لحظة العدّ فتصمد المزامنة الأوفلاينية. */
  entryMethod?: "SCAN_HID" | "SCAN_CAMERA" | "MANUAL_AUTHORIZED" | "SEARCH_PICK";
  /** الباركود الممسوح فعلاً (لطرق المسح) — يعيد الخادمُ حلّه ويطابقه بالمتغيّر. */
  scannedBarcode?: string | null;
  /** وقت الحفظ المحلي (ISO). */
  queuedAt: string;
}

const ACTOR_SCOPE_STORAGE_KEY = "alroya.countQueue.actorScope";
let activeActorScope = "";

export function setCountQueueActorScope(userId: number | string | null | undefined): void {
  const normalized = userId == null ? "" : String(userId).trim();
  activeActorScope = normalized;
  try {
    if (typeof sessionStorage === "undefined") return;
    if (!normalized) sessionStorage.removeItem(ACTOR_SCOPE_STORAGE_KEY);
    else sessionStorage.setItem(ACTOR_SCOPE_STORAGE_KEY, normalized);
  } catch {
    // ignore storage restriction
  }
}

function resolveScopeSegment(userId?: number | string | null): string {
  if (userId != null && String(userId).trim() !== "") {
    return `u_${String(userId).trim()}`;
  }
  if (activeActorScope) {
    return `u_${activeActorScope}`;
  }
  try {
    if (typeof sessionStorage !== "undefined") {
      const stored = sessionStorage.getItem(ACTOR_SCOPE_STORAGE_KEY)?.trim();
      if (stored) return `u_${stored}`;
    }
  } catch {
    // ignore
  }
  return "anon";
}

const keyFor = (sessionCode: string, userId?: number | string | null) =>
  `countq_${resolveScopeSegment(userId)}_${sessionCode}`;

function isQueuedCount(v: unknown): v is QueuedCount {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.clientRequestId === "string" &&
    typeof o.variantId === "number" &&
    Number.isFinite(o.variantId) &&
    typeof o.qty === "number" &&
    Number.isFinite(o.qty) &&
    (o.unitBreakdown === undefined || typeof o.unitBreakdown === "string") &&
    (o.entryMethod === undefined || typeof o.entryMethod === "string") &&
    (o.scannedBarcode === undefined ||
      o.scannedBarcode === null ||
      typeof o.scannedBarcode === "string") &&
    typeof o.queuedAt === "string"
  );
}

function safeRead(sessionCode: string, userId?: number | string | null): QueuedCount[] {
  try {
    const raw = localStorage.getItem(keyFor(sessionCode, userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQueuedCount);
  } catch {
    return [];
  }
}

function safeWrite(sessionCode: string, items: QueuedCount[], userId?: number | string | null): boolean {
  try {
    const k = keyFor(sessionCode, userId);
    if (items.length === 0) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

export function enqueue(sessionCode: string, item: QueuedCount, userId?: number | string | null): boolean {
  const items = safeRead(sessionCode, userId).filter((q) => q.variantId !== item.variantId);
  items.push(item);
  return safeWrite(sessionCode, items, userId);
}

export function peekAll(sessionCode: string, userId?: number | string | null): QueuedCount[] {
  return safeRead(sessionCode, userId);
}

export function remove(sessionCode: string, clientRequestId: string, userId?: number | string | null): void {
  const items = safeRead(sessionCode, userId);
  const next = items.filter((q) => q.clientRequestId !== clientRequestId);
  if (next.length !== items.length) safeWrite(sessionCode, next, userId);
}

export function size(sessionCode: string, userId?: number | string | null): number {
  return safeRead(sessionCode, userId).length;
}

/* ── طابور «الباركود المجهول» (ب-٤/مراجعة Codex #2) — لا يضيع عند الانقطاع ── */

export interface QueuedUnknownScan {
  clientRequestId: string;
  barcode: string;
  queuedAt: string;
}

const uKeyFor = (sessionCode: string, userId?: number | string | null) =>
  `countq_unknown_${resolveScopeSegment(userId)}_${sessionCode}`;
const MAX_UNKNOWN_QUEUE_ITEMS = 500;

function isQueuedUnknown(v: unknown): v is QueuedUnknownScan {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.clientRequestId === "string" &&
    typeof o.barcode === "string" &&
    typeof o.queuedAt === "string"
  );
}

function safeReadUnknown(sessionCode: string, userId?: number | string | null): QueuedUnknownScan[] {
  try {
    const raw = localStorage.getItem(uKeyFor(sessionCode, userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isQueuedUnknown) : [];
  } catch {
    return [];
  }
}

function safeWriteUnknown(sessionCode: string, items: QueuedUnknownScan[], userId?: number | string | null): boolean {
  if (items.length > MAX_UNKNOWN_QUEUE_ITEMS) return false;
  try {
    const k = uKeyFor(sessionCode, userId);
    if (items.length === 0) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

export function enqueueUnknown(sessionCode: string, item: QueuedUnknownScan, userId?: number | string | null): boolean {
  const items = safeReadUnknown(sessionCode, userId).filter((q) => q.barcode !== item.barcode);
  items.push(item);
  return safeWriteUnknown(sessionCode, items, userId);
}

export function peekUnknown(sessionCode: string, userId?: number | string | null): QueuedUnknownScan[] {
  return safeReadUnknown(sessionCode, userId);
}

export function removeUnknown(sessionCode: string, clientRequestId: string, userId?: number | string | null): void {
  const items = safeReadUnknown(sessionCode, userId);
  const next = items.filter((q) => q.clientRequestId !== clientRequestId);
  if (next.length !== items.length) safeWriteUnknown(sessionCode, next, userId);
}

/**
 * مولّد clientRequestId — UUID v4.
 * `crypto.randomUUID` متاح في السياقات الآمنة فقط (https/localhost)؛ داخل شبكة
 * المتجر (http://192.168.x.x) نولّد v4 عبر `getRandomValues` المتاح في كل السياقات.
 */
export function newClientRequestId(): string {
  const c: Crypto | undefined = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // الإصدار 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // المتغيّر RFC 4122
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
