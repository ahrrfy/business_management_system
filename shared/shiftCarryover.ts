/**
 * عقود وثوابت الورديات العابرة للأيام (المتأخرة الإغلاق) وتنبيه تجاوز ١٤ ساعة
 * — بتوقيت بغداد الثابت (UTC+3) مستقلّاً عن المنطقة الزمنية للخادم أو المتصفح.
 */

const BAGHDAD_OFFSET_MS = 3 * 60 * 60 * 1000;

export const LONG_OPEN_SHIFT_HOURS = 14;
export const LONG_OPEN_SHIFT_MS = LONG_OPEN_SHIFT_HOURS * 60 * 60 * 1000;

export const LONG_OPEN_SHIFT_ALERT_BANNER =
  "تنبيه: وردية مفتوحة منذ أكثر من ١٤ ساعة";

export const DAY_CLOSE_CARRYOVER_IN_LABEL =
  "وردية مفتوحة من يوم سابق أُغلقت وسُلّم نقدها في هذا اليوم";

export interface BaghdadDateParts {
  ymd: string;
  ddmm: string;
  ddmmyyyy: string;
  hhmm: string;
  epochMs: number;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function toBaghdadParts(
  value: Date | string | number | null | undefined,
): BaghdadDateParts | null {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const [y, m, d] = value.trim().split("-").map(Number);
    const epochMs = Date.UTC(y, m - 1, d) - BAGHDAD_OFFSET_MS;
    return {
      ymd: value.trim(),
      ddmm: `${pad2(d)}/${pad2(m)}`,
      ddmmyyyy: `${pad2(d)}/${pad2(m)}/${y}`,
      hhmm: "00:00",
      epochMs,
    };
  }
  const d = value instanceof Date ? value : new Date(value);
  const ms = d.getTime();
  if (Number.isNaN(ms)) return null;
  const b = new Date(ms + BAGHDAD_OFFSET_MS);
  const year = b.getUTCFullYear();
  const month = b.getUTCMonth() + 1;
  const day = b.getUTCDate();
  const hours = b.getUTCHours();
  const minutes = b.getUTCMinutes();
  return {
    ymd: `${year}-${pad2(month)}-${pad2(day)}`,
    ddmm: `${pad2(day)}/${pad2(month)}`,
    ddmmyyyy: `${pad2(day)}/${pad2(month)}/${year}`,
    hhmm: `${pad2(hours)}:${pad2(minutes)}`,
    epochMs: ms,
  };
}

/** هل أُغلقت الوردية في يوم تقويمي ببغداد يختلف عن يوم فتحها؟ */
export function isCrossDayShiftCarryover(
  openedAt: Date | string | number | null | undefined,
  closedAt: Date | string | number | null | undefined,
): boolean {
  const opened = toBaghdadParts(openedAt);
  const closed = toBaghdadParts(closedAt);
  if (!opened || !closed) return false;
  return opened.ymd !== closed.ymd;
}

/** شارة الوردية المرحّلة: «وردية مرحّلة (فُتحت DD/MM · أُغلقت DD/MM — HH:MM)». */
export function formatCarryoverShiftBadge(
  openedAt: Date | string | number | null | undefined,
  closedAt: Date | string | number | null | undefined,
): string | null {
  const opened = toBaghdadParts(openedAt);
  const closed = toBaghdadParts(closedAt);
  if (!opened || !closed || opened.ymd === closed.ymd) return null;
  return `وردية مرحّلة (فُتحت ${opened.ddmm} · أُغلقت ${closed.ddmm} — ${closed.hhmm})`;
}

/** هل تجاوزت الوردية المفتوحة ١٤ ساعة دون إغلاق؟ */
export function isLongOpenShift(
  status: string | null | undefined,
  openedAt: Date | string | number | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (status !== "OPEN") return false;
  const opened = toBaghdadParts(openedAt);
  if (!opened) return false;
  return nowMs - opened.epochMs > LONG_OPEN_SHIFT_MS;
}

/** عدد الساعات الكاملة المنقضية منذ فتح الوردية. */
export function shiftOpenDurationHours(
  openedAt: Date | string | number | null | undefined,
  nowMs: number = Date.now(),
): number {
  const opened = toBaghdadParts(openedAt);
  if (!opened) return 0;
  return Math.max(0, Math.floor((nowMs - opened.epochMs) / (60 * 60 * 1000)));
}

/** نص الإحالة المرجعية في يوم الفتح الأصلي لوردية بقيت مفتوحة وأُغلقت في يوم لاحق (دون ازدواج مالي). */
export function formatDayCloseCarryoverOutLabel(
  closedAt: Date | string | number | null | undefined,
): string {
  const closed = toBaghdadParts(closedAt);
  if (!closed) {
    return "بقيت مفتوحة وتجاوزت نهاية اليوم دون إغلاق بعد";
  }
  return `بقيت مفتوحة وأُغلقت في يوم ${closed.ddmmyyyy} (${closed.hhmm})`;
}
