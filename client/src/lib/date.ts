// تنسيق تواريخ موحّد **للعرض فقط** (ar-IQ + أرقام لاتينية) — يلغي تكرار دوال fmtDate/fmtDateTime
// المحلية المنتشرة في الصفحات (PeriodLock/YearEnd/Settings/CreditApprovals/KioskDevices/Production/
// WIPReport/CashOrphan…) ويصحّح تضارب en-GB/ar-IQ وعرض YYYY-MM-DD الخام.
// الاستعمال: import { fmtDate, fmtDateTime, fmtTime, fmtDateRange } from "@/lib/date";
// ⛔ للعرض فقط — لا تستعمله في حمولات الـAPI (التواريخ تُرسَل ISO/YYYY-MM-DD كما هي).

export type DateInput = string | number | Date | null | undefined;

const pad2 = (n: number) => String(n).padStart(2, "0");

/** يحوّل أي مدخل إلى Date صالح، أو null. تواريخ YYYY-MM-DD البحتة تُفسَّر **محلياً**
 *  (تجنّب انزياح يوم بسبب UTC مع توقيت العراق +3). */
export function toDate(v: DateInput): Date | null {
  if (v == null || v === "") return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return isNaN(d.getTime()) ? null : d;
    }
  }
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

/** تاريخ فقط: «21/06/2026». فارغ/غير صالح ⇒ «—». */
export function fmtDate(v: DateInput): string {
  const d = toDate(v);
  if (!d) return "—";
  // نبني النص رقمياً بدلاً من Intl: تنسيق ar-IQ يضيف محارف اتجاه مخفية
  // وعلامة «م»، فتتفكك التواريخ داخل خلايا LTR وتظهر مقتطعة/مقلوبة.
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** تاريخ ووقت ثابت الاتجاه بنظام 24 ساعة: «21/06/2026، 14:30». فارغ/غير صالح ⇒ «—». */
export function fmtDateTime(v: DateInput): string {
  const d = toDate(v);
  if (!d) return "—";
  return `${fmtDate(d)}، ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** وقت فقط بنظام 24 ساعة: «14:30». فارغ/غير صالح ⇒ «—». */
export function fmtTime(v: DateInput): string {
  const d = toDate(v);
  if (!d) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const BAGHDAD_OFFSET_MS = 3 * 3600_000;

/** تاريخ بتوقيت بغداد الثابت (UTC+3) للمطبوعات الرسمية والوصولات: «21/06/2026». */
export function fmtBaghdadDate(v: DateInput): string {
  if (v == null || v === "") return "—";
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  const d = toDate(v);
  if (!d) return "—";
  const b = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
  return `${pad2(b.getUTCDate())}/${pad2(b.getUTCMonth() + 1)}/${b.getUTCFullYear()}`;
}

/** وقت بتوقيت بغداد الثابت (UTC+3) بنظام 24 ساعة للمطبوعات: «17:30». */
export function fmtBaghdadTime(v: DateInput): string {
  if (v == null || v === "") return "—";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) {
    return "00:00";
  }
  const d = toDate(v);
  if (!d) return "—";
  const b = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
  return `${pad2(b.getUTCHours())}:${pad2(b.getUTCMinutes())}`;
}

/** تاريخ ووقت بتوقيت بغداد الثابت (UTC+3): «21/06/2026، 17:30». */
export function fmtBaghdadDateTime(v: DateInput): string {
  const dt = fmtBaghdadDate(v);
  if (dt === "—") return "—";
  return `${dt}، ${fmtBaghdadTime(v)}`;
}

/** مدى تاريخين: «21/06/2026 — 30/06/2026». كلاهما فارغ ⇒ «—». */
export function fmtDateRange(from: DateInput, to: DateInput): string {
  const a = fmtDate(from);
  const b = fmtDate(to);
  if (a === "—" && b === "—") return "—";
  return `${a} — ${b}`;
}

export function startOfDayISO(ymd: string): string {
  const trimmed = ymd.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return new Date(trimmed).toISOString();
  return new Date(`${trimmed}T00:00:00.000+03:00`).toISOString();
}

export function endOfDayISO(ymd: string): string {
  const trimmed = ymd.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return new Date(trimmed).toISOString();
  return new Date(`${trimmed}T23:59:59.999+03:00`).toISOString();
}
