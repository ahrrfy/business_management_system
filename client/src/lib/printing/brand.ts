// ثوابت العلامة التجارية لمكتبة العربية — مشتركة بين كل قوالب الطباعة
// المصدر البصري: تسليم «مطبوعات مكتبة العربية» ٥/٧/٢٦ (README + dc.html) — عالية الدقة.
import Decimal from "decimal.js";
import {
  COMPANY_IDENTITY,
  resolveCompanyIdentity,
  sanitizeCompanyLogoUrl,
  type CompanyIdentityData,
  type CompanyIdentityPhone,
} from "@shared/companyIdentity";
import { moneyInput, round2 } from "../money";

/**
 * علامة الألوان — قيم HEX نهائية من تسليم التصميم (README).
 * الحبر أسود خالص لكل النصوص. الأخضر رمز هوية فقط. الأحمر للمتبقي/الدَين. الكهرماني للخصم/الضريبة/الجزئي.
 * الأسماء القديمة (green/greenDark/orange…) مُبقاة كأسماء مستعارة لتوافق الملفات المُشيَّدة قبل ٥/٧ مع
 * سلوكها البصري السابق. الأسماء الجديدة تحمل الرقم الحرفي من التسليم.
 */
export const BRAND = {
  // ── أخضر العلامة الرسمي المعتمد لمكتبة ومطبعة العربية ─────────────────
  green: "#0A6B53", // نص/حدود
  greenDark: "#0D3B2E", // خلفية شريط الإجمالي ورأس الجدول
  greenDeep: "#0D3B2E", // اسم مستعار
  greenLight: "#CFE7DE",
  greenPale: "#F0F9F5",
  greenMist: "#F0F9F5",
  greenAccentText: "#CFE7DE", // نص أخضر فاتح داخل شريط الإجمالي الداكن

  // ── نص ── (كل النصوص أسود بطلب صريح من العميل) ─────────────────────
  text: "#000000",
  textSec: "#000000",
  textMuted: "#000000",
  textFaint: "#4E5148", // رمادي فاتح لعبارات الفوتر/التنبيه الفرعي فقط
  ink: "#1C1F1D", // «شبه أسود» للاستدارات وحدود الجداول الخارجية

  // ── تنبيه أحمر (متبقّي/دين) ────────────────────────────────────────
  alert: "#8A1F11",
  alertBg: "#FDECEA",
  alertBorder: "#F0C4BD",

  // ── كهرماني (خصم/ضريبة/حالة جزئية) ────────────────────────────────
  orange: "#92400E",
  orangeLight: "#FDECEA", // للأمانة: التصميم لا يستعمل خلفية كهرمانية، فقط حدود دائرية
  orangePale: "#FCFAF6",
  orangeDark: "#92400E",

  // ── حدود وخلفيات محايدة ───────────────────────────────────────────
  border: "#E7E7E2",
  borderDk: "#6B6E66", // حدود الجداول الداخلية (1.5px)
  borderLight: "#EEEEE9", // خطوط بيانات متقطّعة داخل بطاقات الميتا
  borderMist: "#E2E2DD", // إطار الزخرفة الداخلي على بُعد 24px
  borderLogo: "#D6D6CF",

  // خلفيات
  bg: "#FCFCFA",
  bgWarm: "#FAFAF7",
  zebra: "#F6F6F2", // تناوب صفوف الجدول
  page: "#EAE9E4", // خلفية شاشة المعاينة (خارج الورقة)
  paper: "#FFFFFF",

  white: "#FFFFFF",
};

let currentDynamicCompanyProfile: Partial<CompanyIdentityData> | null = null;

const PROFILE_SYNC_CHANNEL = "alroya_company_profile_sync";
let syncChannel: BroadcastChannel | null = null;
if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
  try {
    syncChannel = new BroadcastChannel(PROFILE_SYNC_CHANNEL);
    syncChannel.onmessage = (event) => {
      if (event.data && typeof event.data === "object" && "profile" in event.data) {
        currentDynamicCompanyProfile = event.data.profile;
      }
    };
  } catch {
    // سقوط آمن عند غياب دعم BroadcastChannel
  }
}

/** يضبط بيانات هوية المنشأة المسترجعة ديناميكياً من قاعدة البيانات */
export function setDynamicCompanyProfile(
  profile: Partial<CompanyIdentityData> | null,
  options?: { broadcast?: boolean },
): void {
  currentDynamicCompanyProfile = profile;
  if (options?.broadcast !== false && syncChannel) {
    try {
      syncChannel.postMessage({ profile });
    } catch {
      // تجاهل إذا كانت القناة مغلقة
    }
  }
}

/** يعيد هوية المنشأة الحالية المدمجة ديناميكياً مع القيم الافتراضية المرجعية */
export function getCompanyIdentity(): CompanyIdentityData {
  return resolveCompanyIdentity(currentDynamicCompanyProfile);
}

/**
 * بيانات المنشأة — مصدر الحقيقة في shared/companyIdentity.ts مع دعم البيانات الحية
 * المحفوظة للمنشأة. تدعم الاستعلام المباشر عبر Proxy لتعكس التحديثات الحية فوراً
 * على كافة المستندات وقوالب الطباعة دون الحاجة لإعادة تحميل الصفحة.
 */
export const CO: typeof COMPANY_IDENTITY & { logoUrl?: string | null } = new Proxy(
  COMPANY_IDENTITY as any,
  {
    get(_target, prop, receiver) {
      const active = getCompanyIdentity();
      return Reflect.get(active, prop, receiver);
    },
    has(_target, prop) {
      return Reflect.has(getCompanyIdentity(), prop);
    },
    ownKeys(_target) {
      return Reflect.ownKeys(getCompanyIdentity());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getCompanyIdentity(), prop);
    },
  },
);

/** الأرقام المعروضة في إيصال نقطة البيع (الأقسام الأربعة الأولى) — مصدر واحد للقالب HTML والراسم الحراري */
export const RECEIPT_PHONES: readonly CompanyIdentityPhone[] = new Proxy(
  COMPANY_IDENTITY.phones.slice(0, 4) as any,
  {
    get(_target, prop, receiver) {
      const active = getCompanyIdentity().phones.slice(0, 4);
      const val = Reflect.get(active, prop, receiver);
      if (typeof val === "function") {
        return (val as (...args: any[]) => any).bind(active);
      }
      return val;
    },
    has(_target, prop) {
      return Reflect.has(getCompanyIdentity().phones.slice(0, 4), prop);
    },
    ownKeys(_target) {
      return Reflect.ownKeys(getCompanyIdentity().phones.slice(0, 4));
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getCompanyIdentity().phones.slice(0, 4), prop);
    },
  },
);

/** HTML-escape helper */
export const esc = (s: unknown): string =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );

/** Format number with English locale (comma-separated, decimal.js safe) */
export const fmt = (n: string | number | null | undefined): string => {
  if (n == null || (typeof n === "number" && !Number.isFinite(n))) return "—";
  const trimmed = String(n).trim();
  if (trimmed === "") return "—";
  try {
    if (!new Decimal(trimmed.replace(/,/g, "")).isFinite()) return "—";
  } catch {
    return "—";
  }
  const d = new Decimal(trimmed.replace(/,/g, "")).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const [intPart, fracPart] = d.toFixed(4).split(".");
  const sign = intPart.startsWith("-") ? "-" : "";
  const grouped = (sign ? intPart.slice(1) : intPart).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cleanFrac = (fracPart ?? "").replace(/0+$/, "");
  return cleanFrac ? `${sign}${grouped}.${cleanFrac}` : `${sign}${grouped}`;


};

/** Format currency in IQD */
export const fmtC = (n: string | number | null | undefined): string => {
  if (n == null || (typeof n === "number" && !Number.isFinite(n))) return "—";
  const trimmed = String(n).trim();
  if (trimmed === "") return "—";
  try {
    if (!new Decimal(trimmed.replace(/,/g, "")).isFinite()) return "—";
  } catch {
    return "—";
  }
  const f = fmt(round2(moneyInput(trimmed)).toFixed(2));
  return f === "—" ? "—" : `${f} د.ع`;
};

/** Absolute logo URL for use in print windows (prefers dynamic profile logo if configured and safe) */
export function logoUrl(): string {
  const origin =
    typeof window !== "undefined" && /^https?:\/\//i.test(window.location?.origin ?? "")
      ? window.location.origin
      : "";
  const abs = (u: string) => (origin && u.startsWith("/") && !u.startsWith("//") ? `${origin}${u}` : u);
  const safeDynamic = sanitizeCompanyLogoUrl(getCompanyIdentity().logoUrl);
  return abs(safeDynamic ?? "/logo.png");
}

/** Open a print window with given HTML. يعيد false إن حُجبت النافذة المنبثقة (ليُبلَّغ المستخدم). */
let reservedPrintWindow: Window | null = null;

export interface PrintWindowOptions {
  /** Explicit reservation, including null when the user's popup reservation failed. */
  into?: Window | null;
}

/** Reserve one document during the click without sharing or replacing another job's window. */
export function preopenDocumentWindow(opts = "width=900,height=1100"): Window | null {
  if (typeof window === "undefined") return null;
  let opened: Window | null = null;
  try {
    opened = window.open("", "_blank", opts);
    if (!opened) return null;
    opened.document.write(
      '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>جاري تجهيز المستند</title></head>' +
        '<body style="font-family:Arial,sans-serif;display:grid;place-items:center;min-height:90vh;color:#555">' +
        "<p>جاري حفظ المستند وتجهيز قالب الطباعة المعتمد…</p></body></html>",
    );
    opened.document.close();
    return opened;
  } catch {
    try { opened?.close(); } catch { /* A failed reservation must not leak an empty window. */ }
    return null;
  }
}

/**
 * Reserve the popup synchronously from the user's "save and print" click.
 * The approved template consumes it after the asynchronous save/navigation.
 */
export function reservePrintWindow(opts = "width=900,height=1100"): boolean {
  if (typeof window === "undefined") return false;
  if (reservedPrintWindow && !reservedPrintWindow.closed)
    reservedPrintWindow.close();
  reservedPrintWindow = preopenDocumentWindow(opts);
  return reservedPrintWindow != null;
}

export function releaseReservedPrintWindow(): void {
  if (reservedPrintWindow && !reservedPrintWindow.closed)
    reservedPrintWindow.close();
  reservedPrintWindow = null;
}

export function openPrintWindow(
  html: string,
  opts = "width=900,height=1100",
  options?: PrintWindowOptions,
): boolean {
  if (typeof window === "undefined") return false;
  const explicit = options != null && "into" in options;
  const w = explicit
    ? options.into
    : reservedPrintWindow && !reservedPrintWindow.closed
      ? reservedPrintWindow
      : window.open("", "_blank", opts);
  if (!explicit) reservedPrintWindow = null;
  if (!w || w.closed) return false;
  try {
    w.document.open();
    w.document.write(html);
    w.document.close();
  } catch {
    return false;
  }

  // تحصين دفاعي مباشر (Defense-in-Depth):
  // بما أن النافذة فُتحت محلياً من نفس الأصل (about:blank)، يربط المتصل الأحداث برمجياً مباشرة على DOM
  // لضمان استجابة أزرار الشريط (طباعة، حفظ PDF، إغلاق) بنسبة 100% حتى لو عطلت سياسة المتصفح الأحداث المضمنة.
  try {
    const bindToolbar = () => {
      try {
        const doc = w.document;
        if (!doc) return;
        const showUnreadyPayslip = () => {
          const toolbar = doc.querySelector('.doc-toolbar[data-payslip="true"]');
          if (!toolbar) return false;
          let notice = doc.getElementById("payslip-print-error");
          if (!notice) {
            notice = doc.createElement("div");
            notice.id = "payslip-print-error";
            notice.setAttribute("role", "alert");
            notice.style.cssText = `background:${BRAND.alertBg};color:${BRAND.alert};padding:8px 12px;font-size:12px;font-weight:700`;
            toolbar.insertAdjacentElement("afterend", notice);
          }
          notice.hidden = false;
          notice.textContent = "لم يكتمل تجهيز القسيمة للطباعة. انتظر قليلاً أو أعد فتح المعاينة.";
          return true;
        };
        const printBtn = doc.getElementById("doc-btn-print");
        if (printBtn && !(printBtn as any).__bound) {
          (printBtn as any).__bound = true;
          printBtn.addEventListener("click", () => {
            if (typeof (w as any).printDoc === "function") {
              (w as any).printDoc();
            } else if (!showUnreadyPayslip()) {
              w.focus();
              w.print();
            }
          });
        }
        const saveBtn = doc.getElementById("doc-btn-save-pdf");
        if (saveBtn && !(saveBtn as any).__bound) {
          (saveBtn as any).__bound = true;
          saveBtn.addEventListener("click", () => {
            if (typeof (w as any).saveDocAsPdf === "function") {
              (w as any).saveDocAsPdf();
            } else if (!showUnreadyPayslip()) {
              w.print();
            }
          });
        }
        const closeBtn = doc.getElementById("doc-btn-close");
        if (closeBtn && !(closeBtn as any).__bound) {
          (closeBtn as any).__bound = true;
          closeBtn.addEventListener("click", () => {
            if (typeof (w as any).closeDocPreview === "function") {
              (w as any).closeDocPreview();
            } else {
              try {
                w.close();
              } catch {}
            }
          });
        }
      } catch {}
    };
    bindToolbar();
    // تكرار المحاولة لضمان الربط حتى لو استغرق بناء الـ DOM وقتاً في المتصفح
    [50, 150, 300, 600, 1200].forEach((ms) => {
      window.setTimeout(bindToolbar, ms);
    });
  } catch {}

  return true;
}

if (typeof window !== "undefined") {
  window.addEventListener("message", (event) => {
    // حماية ضد Cross-Origin Message Injection: قبول الرسائل من نفس الأصل فقط
    if (event.origin !== window.location.origin) return;
    if (event.data?.type === "CLOSE_PRINT_WINDOW") {
      try {
        if (
          event.source &&
          typeof (event.source as Window).close === "function"
        ) {
          (event.source as Window).close();
        }
      } catch {}
    }
  });
}

/**
 * خط Cairo مستضاف محلياً لقوالب الطباعة (بلا Google Fonts CDN) ⇒ تطبع المستندات بالخط الصحيح **بلا إنترنت**.
 * الملفات في client/public/fonts/ تُخدَم من خادم التطبيق؛ نستعمل أصلاً مطلقاً (origin) لأن نافذة الطباعة
 * تُفتح كـabout:blank فلا تُحلّ المسارات النسبية. لكل وزن: وجهٌ لاتيني (افتراضي) + وجهٌ عربي (بنطاق يونيكود).
 */
export const FONT_ORIGIN =
  typeof window !== "undefined" ? window.location.origin : "";
const CAIRO_ARABIC_RANGE =
  "U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0898-08E1,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC";
export const CAIRO_FONT = `<style>${[400, 500, 600, 700, 800, 900]
  .map(
    (w) =>
      `@font-face{font-family:'Cairo';font-style:normal;font-weight:${w};font-display:swap;src:url('${FONT_ORIGIN}/fonts/cairo-latin-${w}-normal.woff2') format('woff2')}` +
      `@font-face{font-family:'Cairo';font-style:normal;font-weight:${w};font-display:swap;src:url('${FONT_ORIGIN}/fonts/cairo-arabic-${w}-normal.woff2') format('woff2');unicode-range:${CAIRO_ARABIC_RANGE}}`,
  )
  .join("")}${[400, 700]
  .map(
    (w) =>
      `@font-face{font-family:'IBM Plex Sans Arabic';font-style:normal;font-weight:${w};font-display:swap;src:url('${FONT_ORIGIN}/fonts/ibm-plex-sans-arabic-latin-${w}-normal.woff2') format('woff2')}` +
      `@font-face{font-family:'IBM Plex Sans Arabic';font-style:normal;font-weight:${w};font-display:swap;src:url('${FONT_ORIGIN}/fonts/ibm-plex-sans-arabic-arabic-${w}-normal.woff2') format('woff2');unicode-range:${CAIRO_ARABIC_RANGE}}`,
  )
  .join("")}</style>`;

/**
 * الرابط الإنتاجي الثابت للمتجر الإلكتروني لتضمينه في رمز الاستجابة السريعة (QR) على الإيصالات
 * المطبوعة للزبائن — دائماً الدومين الإنتاجي العام (alarabiya.online/store) حتى وإن طُبع من كاشير محلي.
 */
export const STOREFRONT_URL = "https://alarabiya.online/store";
