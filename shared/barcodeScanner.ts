/**
 * تحويل ناتج قارئ HID عندما يكون تخطيط لوحة المفاتيح في Windows مضبوطاً على العربية (101).
 *
 * القارئ لا يرسل «نصاً»؛ بل يرسل مواقع مفاتيح. لذلك يصبح INV مثلاً ÷آ{ عند التخطيط العربي.
 * هذه الدالة مخصّصة حصراً لمدخل قارئ مؤكّد بالتوقيت أو البادئة، وليست لتطبيع البحث العربي اليدوي.
 */
const ARABIC_101_TO_ASCII: Readonly<Record<string, string>> = Object.freeze({
  // الصف العلوي
  "ذ": "`", "ّ": "~",

  // QWERTY
  "ض": "q", "ص": "w", "ث": "e", "ق": "r", "ف": "t", "غ": "y", "ع": "u", "ه": "i", "خ": "o", "ح": "p",
  "ج": "[", "د": "]",
  "َ": "Q", "ً": "W", "ُ": "E", "ٌ": "R", "لإ": "T", "إ": "Y", "‘": "U", "÷": "I", "×": "O", "؛": "P",
  "<": "{", ">": "}",

  // ASDF
  "ش": "a", "س": "s", "ي": "d", "ب": "f", "ل": "g", "ا": "h", "ت": "j", "ن": "k", "م": "l", "ك": ";", "ط": "'",
  "ِ": "A", "ٍ": "S", "]": "D", "[": "F", "لأ": "G", "أ": "H", "ـ": "J", "،": "K", "/": "L",

  // ZXCV
  "ئ": "z", "ء": "x", "ؤ": "c", "ر": "v", "لا": "b", "ى": "n", "ة": "m", "و": ",", "ز": ".", "ظ": "/",
  "ْ": "X", "}": "C", "{": "V", "لآ": "B", "آ": "N", "’": "M", ",": "<", ".": ">", "؟": "?", "٪": "%",
});

const ARABIC_INDIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const MULTI_CHAR_KEYS = ["لإ", "لأ", "لآ", "لا"] as const;
// استثناء الأرقام الهندية/الفارسية (٠-٩، ۰-۹) وفواصلها الرقمية (٫، ٬) حتى لا يُفعَّل تحويل تخطيط QWERTY فيفسد / و . و ,
const HAS_ARABIC_LAYOUT_OUTPUT = /[\u0600-\u065f\u066a\u066d-\u06ef\u06fa-\u06ff\u0750-\u077f\u08a0-\u08ff÷×‘’]/;
const HAS_ARABIC_SHIFT_ASCII_PREFIX = /^[{}[\]/]{1,4}[-|]\d/;

function latinDigit(char: string): string | null {
  const arabicIndex = ARABIC_INDIC_DIGITS.indexOf(char);
  if (arabicIndex >= 0) return String(arabicIndex);
  const persianIndex = PERSIAN_DIGITS.indexOf(char);
  return persianIndex >= 0 ? String(persianIndex) : null;
}

const INVISIBLE_FORMAT_MARKS = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
/**
 * بادئة معرّف المعيار الدولي للماسحات (ISO/IEC 15424 AIM Identifier): `]` + حرف رمزٍ + خانة معدِّل،
 * مثل ]E0 (لـ EAN) أو ]C1 (لـ Code-128). نشترط **حرفاً** بعد `]` مباشرةً (صيغة AIM الحقيقية) كي لا
 * نجرّد محتوى باركودٍ مشروعٍ يبدأ صدفةً بـ`]` متبوعاً برقم.
 */
const AIM_CODE_IDENTIFIER = /^\][A-Za-z][A-Za-z0-9]/;

export function normalizeBarcodeScannerInput(raw: string, options?: { forcePhysicalBurstLayout?: boolean }): string {
  if (!raw) return "";
  const cleaned = raw.replace(INVISIBLE_FORMAT_MARKS, "").trim();
  // جرّد AIM المرسل حرفياً قبل كشف التخطيط: الأرقام العربية/الفارسية تقع ضمن مجال Unicode
  // العربي، فلا ينبغي أن تجعل `]C1` نفسها تتحوّل إلى `DC1` قبل أن نستطيع التعرّف عليها.
  const scannerPayload = cleaned.replace(AIM_CODE_IDENTIFIER, "").trim();
  const translateLayout = Boolean(options?.forcePhysicalBurstLayout) || HAS_ARABIC_LAYOUT_OUTPUT.test(scannerPayload) || HAS_ARABIC_SHIFT_ASCII_PREFIX.test(scannerPayload);
  let normalized = "";
  for (let index = 0; index < scannerPayload.length;) {
    const multi = translateLayout
      ? MULTI_CHAR_KEYS.find((token) => scannerPayload.startsWith(token, index))
      : undefined;
    if (multi) {
      normalized += ARABIC_101_TO_ASCII[multi];
      index += multi.length;
      continue;
    }

    const char = scannerPayload[index];
    normalized += latinDigit(char) ?? (translateLayout ? ARABIC_101_TO_ASCII[char] : undefined) ?? char;
    index += 1;
  }
  const result = normalized.trim();
  // تجريد بادئة معرّف AIM الدولي إن وُجدت
  return result.replace(AIM_CODE_IDENTIFIER, "").trim();
}

/**
 * تصحيح محافظ للنصوص التي يُراد التحقق من أنها تحمل بادئة باركود مستندية معروفة في النظام:
 * - فواتير: INV-
 * - أوامر شغل: WO-
 * - طلبات متجر/موقع: ORD-
 * - إرساليات توصيل: CN-
 * - حجوزات: RES-
 * - أوامر شراء: PO-
 * - عروض أسعار: QUO-
 * - بطاقات وتراخيص: CUST-, EMP-, USER-, ALR-
 */
export const KNOWN_SYSTEM_PREFIXES = [
  "INV", "ORD", "WO", "CNS", "CN", "RES", "PO", "QUO", "RV", "PV", "CUST", "EMP", "USER", "ALR", "FR", "AE", "CHG", "FC", "AC", "TRK", "SHP", "DR", "STMT",
] as const;

export function looksLikeSystemBarcode(raw: string): boolean {
  if (!raw) return false;
  const normalized = normalizeBarcodeScannerInput(raw);
  return new RegExp(`^(?:${KNOWN_SYSTEM_PREFIXES.join("|")})(?:[-|\\s]+\\d|\\d|[-|][A-Za-z0-9])`, "i").test(normalized);
}

export function hasArabicScannerLayoutOutput(raw: string): boolean {
  if (!raw) return false;
  return HAS_ARABIC_LAYOUT_OUTPUT.test(raw) || HAS_ARABIC_SHIFT_ASCII_PREFIX.test(raw.trim());
}

export const normalizeArabicKeyboardToAscii = normalizeBarcodeScannerInput;

const URL_ENVELOPE_PRIMARY_PARAMS = [
  "payload",
  "order",
  "tracking",
  "tracking_number",
  "trackingNumber",
  "track",
  "waybill",
  "awb",
  "shipment",
  "consignment",
  "parcel",
  "barcode",
  "bill",
  "qr",
] as const;
const URL_ENVELOPE_FALLBACK_PARAMS = [
  "p",
  "ref",
  "code",
  "id",
  "number",
] as const;
const URL_ENVELOPE_PARAMS = [
  ...URL_ENVELOPE_PRIMARY_PARAMS,
  ...URL_ENVELOPE_FALLBACK_PARAMS,
] as const;
const URL_ENVELOPE_PRIMARY_QUERY_RE = new RegExp(
  `[?&](?:${URL_ENVELOPE_PRIMARY_PARAMS.join("|")})=([^&#]+)`,
  "i",
);
const URL_ENVELOPE_FALLBACK_QUERY_RE = new RegExp(
  `[?&](?:${URL_ENVELOPE_FALLBACK_PARAMS.join("|")})=([^&#]+)`,
  "i",
);
const URL_ENVELOPE_PARAM_GROUP = URL_ENVELOPE_PARAMS.join("|");
const URL_ENVELOPE_QUERY_RE = new RegExp(`[?&](?:${URL_ENVELOPE_PARAM_GROUP})=([^&#]+)`, "i");
const URL_ENVELOPE_CARRIER_PATH_RE =
  /\/(?:verify|track|tracking|waybill|awb|shipment|shipments|parcel|parcels|consignment|order|orders|qr)\/(?:view\/|details\/)?([^/?#]+)\/?(?:[/?#]|$)/i;
const URL_ENVELOPE_KEY_PREFIX_RE = new RegExp(`^(?:${URL_ENVELOPE_PARAM_GROUP})=`, "i");
const URL_GENERIC_CARRIER_TAIL_RE =
  /^https?[:;]\/\/[^/?#]+\/(?:[^/?#]+\/)*([A-Za-z0-9_-]*\d[A-Za-z0-9_-]{2,99})\/?(?:[?#]|$)/i;

function extractBarcodeFromUrlCandidate(candidate: string): string | null {
  const isHttpUrl = /^https?[:;]\/\//i.test(candidate);
  const looksLikeUrlEnvelope =
    isHttpUrl ||
    URL_ENVELOPE_QUERY_RE.test(candidate) ||
    URL_ENVELOPE_CARRIER_PATH_RE.test(candidate);
  if (!looksLikeUrlEnvelope) return null;

  try {
    const normalizedUrlCandidate = candidate.replace(/^https?;\/\//i, (m) => m.replace(";", ":"));
    const url = new URL(normalizedUrlCandidate, "http://localhost");
    for (const key of URL_ENVELOPE_PRIMARY_PARAMS) {
      const val = url.searchParams.get(key)?.trim();
      if (val) return val;
    }
    const namedPathMatch = url.pathname.match(
      /\/(?:verify|track|tracking|waybill|awb|shipment|shipments|parcel|parcels|consignment|order|orders|qr)\/(?:view\/|details\/)?([^/?#]+)\/?$/i,
    );
    if (namedPathMatch?.[1]) {
      const cleanedPathToken = decodeURIComponent(namedPathMatch[1])
        .replace(URL_ENVELOPE_KEY_PREFIX_RE, "")
        .trim();
      if (
        cleanedPathToken &&
        !/^(?:view|details?|show|index(?:\.[a-z0-9]+)?|print|status|search|lookup)$/i.test(
          cleanedPathToken,
        )
      ) {
        return cleanedPathToken;
      }
    }
    for (const key of URL_ENVELOPE_FALLBACK_PARAMS) {
      const val = url.searchParams.get(key)?.trim();
      if (val) return val;
    }
    if (isHttpUrl) {
      const segments = url.pathname.split("/").filter(Boolean);
      const tail = segments[segments.length - 1];
      if (tail) {
        const decodedTail = decodeURIComponent(tail).replace(URL_ENVELOPE_KEY_PREFIX_RE, "").trim();
        if (/^(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{3,100}$/.test(decodedTail)) {
          return decodedTail;
        }
      }
    }
  } catch {
    // متابعة للتحليل البديل بـ regex
  }

  const primaryQueryMatch = candidate.match(URL_ENVELOPE_PRIMARY_QUERY_RE);
  if (primaryQueryMatch?.[1]) {
    try {
      return decodeURIComponent(primaryQueryMatch[1]).trim();
    } catch {
      return primaryQueryMatch[1].trim();
    }
  }

  const pathMatch = candidate.match(URL_ENVELOPE_CARRIER_PATH_RE);
  if (pathMatch?.[1]) {
    let cleanedPathToken = "";
    try {
      cleanedPathToken = decodeURIComponent(pathMatch[1])
        .replace(URL_ENVELOPE_KEY_PREFIX_RE, "")
        .trim();
    } catch {
      cleanedPathToken = pathMatch[1].replace(URL_ENVELOPE_KEY_PREFIX_RE, "").trim();
    }
    if (
      cleanedPathToken &&
      !/^(?:view|details?|show|index(?:\.[a-z0-9]+)?|print|status|search|lookup)$/i.test(
        cleanedPathToken,
      )
    ) {
      return cleanedPathToken;
    }
  }

  const fallbackQueryMatch = candidate.match(URL_ENVELOPE_FALLBACK_QUERY_RE);
  if (fallbackQueryMatch?.[1]) {
    try {
      return decodeURIComponent(fallbackQueryMatch[1]).trim();
    } catch {
      return fallbackQueryMatch[1].trim();
    }
  }

  if (isHttpUrl) {
    const tailMatch = candidate.match(URL_GENERIC_CARRIER_TAIL_RE);
    if (tailMatch?.[1]) {
      return tailMatch[1].replace(URL_ENVELOPE_KEY_PREFIX_RE, "").trim();
    }
  }

  return null;
}

/**
 * يستخرج حمولة الباركود من أغلفة روابط التحقق وبوالص شركات التوصيل (QR URLs) مثل:
 * `?payload=...`، `?tracking=...`، `?waybill=...`، `/verify/<code>`، `/track/<code>`، `/orders/view/<code>`،
 * بما في ذلك الروابط المقروءة تحت تخطيط لوحة المفاتيح العربية (101) مثل `اففحس:ظظ...`،
 * دون إفساد روابط UTF-8 التي تحوي معاملات عربية مثل `?city=بغداد` ودون المساس بأي بحث عربي يدوي عادي.
 */
export function unwrapBarcodeScanEnvelope(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.replace(INVISIBLE_FORMAT_MARKS, "").trim();
  if (!trimmed || trimmed.length > 2000) return raw;
  const directDigitsFolded = normalizeDigitsOnly(trimmed);
  const directExtracted = extractBarcodeFromUrlCandidate(directDigitsFolded);
  if (directExtracted) return directExtracted;

  const asciiCandidate = normalizeBarcodeScannerInput(trimmed);
  if (asciiCandidate !== directDigitsFolded) {
    const layoutExtracted = extractBarcodeFromUrlCandidate(asciiCandidate);
    if (layoutExtracted) return layoutExtracted;
  }

  return raw;
}

export function normalizeKnownSystemBarcode(raw: string, options?: { physicalBurst?: boolean }): string {
  if (!raw) return "";
  const unwrapped = unwrapBarcodeScanEnvelope(raw);
  const normalized = normalizeBarcodeScannerInput(unwrapped, { forcePhysicalBurstLayout: options?.physicalBurst });
  if (!looksLikeSystemBarcode(normalized)) {
    if (unwrapped !== raw) return normalized;
    if (options?.physicalBurst) return normalized;
    return raw.startsWith("]") ? normalized : raw;
  }
  const spaceMatch = normalized.match(new RegExp(`^(${KNOWN_SYSTEM_PREFIXES.join("|")})\\s+([A-Za-z0-9].*)$`, "i"));
  if (spaceMatch) {
    return `${spaceMatch[1].toUpperCase()}-${spaceMatch[2].trim()}`;
  }
  const match = normalized.match(new RegExp(`^(${KNOWN_SYSTEM_PREFIXES.join("|")})([-|]?.*)$`, "i"));
  if (match) {
    return `${match[1].toUpperCase()}${match[2]}`;
  }
  return normalized;
}

/**
 * يُزيل الأصفار البادئة (0, 00, 000) من رقم التتبع أو بوليصة شركة التوصيل للحصول على النواة الرقمية:
 * - "0404221" => "404221"
 * - "00404221" => "404221"
 * - "000404221" => "404221"
 * - "404221" => "404221"
 * - "000" => "0"
 * - "0" => "0"
 * - "00AB123" => "AB123"
 * - "CN-0123" => "CN-0123"
 */
export function stripTrackingLeadingZeros(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/^0+/, "");
  return stripped.length > 0 ? stripped : "0";
}

export interface TrackingRefNormalizeOptions {
  forcePhysicalBurstLayout?: boolean;
  /** عند false (مثل استيراد ملفات CSV/XLSX)، تُطوى الأرقام الشرقية وتُقلّم الفراغات دون ترجمة تخطيط لوحة المفاتيح أو بادئات AIM. */
  normalizeScanner?: boolean;
}

function normalizeDigitsOnly(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    out += latinDigit(ch) ?? ch;
  }
  return out;
}

/**
 * يطبّع رقم التتبع أو باركود بوليصة شركة التوصيل للحفظ والمقارنة:
 * يفك روابط QR، يجرّد علامات الاتجاه غير المرئية وبادئة AIM، ويصحّح تخطيط لوحة المفاتيح العربية والأرقام الهندية.
 */
export function canonicalizeTrackingRef(
  raw?: string | null,
  options?: TrackingRefNormalizeOptions,
): string {
  if (raw == null) return "";
  const cleaned = String(raw).replace(INVISIBLE_FORMAT_MARKS, "").trim();
  if (!cleaned) return "";
  if (options?.normalizeScanner === false) {
    return normalizeDigitsOnly(cleaned).trim();
  }
  const unwrapped = unwrapBarcodeScanEnvelope(cleaned);
  return normalizeBarcodeScannerInput(unwrapped, {
    forcePhysicalBurstLayout: options?.forcePhysicalBurstLayout,
  });
}

const TRACKING_CORE_LEADING_ZEROS = new RegExp("^(\\p{L}+[-_/\\s]*)?0+(?=[\\p{L}\\p{N}])", "u");

/**
 * يستخرج مفتاح النواة القياسي لرقم التتبع بعد تجريد الأصفار البادئة (سواء في بداية الرقم أو بعد بادئة الشركة):
 * - "0468286" / "00468286" / "468286" => "468286"
 * - "BG-0468286" / "BG-468286" => "bg-468286"
 * - "000" / "0" => "0"
 */
export function trackingCoreKey(
  raw?: string | null,
  options?: TrackingRefNormalizeOptions,
): string {
  const canonical = canonicalizeTrackingRef(raw, options);
  if (!canonical) return "";
  const lower = canonical.toLowerCase();
  return lower.replace(TRACKING_CORE_LEADING_ZEROS, (_m, prefix: string | undefined) => prefix ?? "");
}

/**
 * يفحص التكافؤ القانوني بين رقمي تتبع مع التسامح التام مع الأصفار البادئة (0, 00, 000 و BG-0468286 <-> BG-468286):
 * - يطابق أولاً بعد التطبيع القياسي للماسح (مع تصحيح لوحة المفاتيح العربية وتجريد AIM وروابط QR)
 * - يتسامح مع اختلاف الأصفار البادئة إن تطابقت نواة الرمز عبر trackingCoreKey
 */
export function trackingRefsEquivalent(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const normA = canonicalizeTrackingRef(a);
  const normB = canonicalizeTrackingRef(b);
  if (!normA || !normB) return false;
  if (normA.toLowerCase() === normB.toLowerCase()) return true;
  return trackingCoreKey(normA) === trackingCoreKey(normB);
}

export type TrackingCandidateMatchTier = "EXACT" | "CORE" | "AMBIGUOUS" | "NONE";

export interface TrackingCandidateMatchResult<T> {
  tier: TrackingCandidateMatchTier;
  matches: T[];
  canonicalQuery: string;
  coreQuery: string;
}

/**
 * مطابقة طبقية لمرشحي التتبع:
 * - الطبقة 1 (EXACT): التطابق الكامل (بعد التطبيع غير الحساس لحالة الأحرف) يفوز فوراً إن لم يكن ملتبساً.
 * - الطبقة 2 (CORE): التطابق بعد تجريد الأصفار البادئة يفوز فقط عند غياب الطبقة 1 وعدم التباسه بين مجموعات مختلفة.
 */
export function matchTrackingCandidates<T>(
  candidates: readonly T[],
  rawQuery: string | null | undefined,
  getRefs: (candidate: T) => ReadonlyArray<string | null | undefined>,
  options?: TrackingRefNormalizeOptions & {
    getGroupKey?: (candidate: T) => string | number;
  },
): TrackingCandidateMatchResult<T> {
  const canonicalQuery = canonicalizeTrackingRef(rawQuery, options);
  const coreQuery = trackingCoreKey(rawQuery, options);
  if (!canonicalQuery) {
    return { tier: "NONE", matches: [], canonicalQuery: "", coreQuery: "" };
  }
  const canonicalLower = canonicalQuery.toLowerCase();
  const groupCount = (rows: readonly T[]) =>
    options?.getGroupKey
      ? new Set(rows.map((row) => options.getGroupKey!(row))).size
      : rows.length;

  const exactMatches = candidates.filter((candidate) =>
    getRefs(candidate).some((ref) => {
      if (!ref) return false;
      return canonicalizeTrackingRef(ref, options).toLowerCase() === canonicalLower;
    }),
  );
  if (exactMatches.length > 0) {
    return {
      tier: groupCount(exactMatches) === 1 ? "EXACT" : "AMBIGUOUS",
      matches: exactMatches,
      canonicalQuery,
      coreQuery,
    };
  }

  const coreMatches = candidates.filter((candidate) =>
    getRefs(candidate).some((ref) => {
      if (!ref) return false;
      return trackingCoreKey(ref, options) === coreQuery;
    }),
  );
  if (coreMatches.length === 0) {
    return { tier: "NONE", matches: [], canonicalQuery, coreQuery };
  }
  return {
    tier: groupCount(coreMatches) === 1 ? "CORE" : "AMBIGUOUS",
    matches: coreMatches,
    canonicalQuery,
    coreQuery,
  };
}

