/**
 * تطبيع أرقام الهواتف العراقية لإرسال WhatsApp Cloud API بصيغة E.164 (`+9647XXXXXXXXX`).
 * يحوّل الأرقام العربية/الفارسية (٠-٩، ۰-۹)، يزيل المسافات والرموز، ويرفض الأرقام القصيرة
 * أو غير الصالحة قبل الإرسال لحماية سمعة الرقم (Quality Rating) وعدم هدر الرصيد.
 */

const ARABIC_INDIC_MAP: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
};

function toAsciiDigits(raw: string): string {
  return raw.replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_MAP[ch] ?? ch);
}

/**
 * يطبّع أي صيغة هاتف عراقي (أو دولي يبدأ بـ+ مع 10-15 رقماً) إلى E.164 صالح،
 * ويعيد null إذا كان الرقم ناقصاً أو تالفاً.
 */
export function normalizeIraqiWhatsAppPhone(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const ascii = toAsciiDigits(String(raw)).trim();
  if (!ascii) return null;

  const hasLeadingPlus = ascii.startsWith("+");
  const digits = ascii.replace(/\D/g, "");
  if (!digits) return null;

  // 00964... -> 964...
  const without00 = digits.startsWith("00") ? digits.slice(2) : digits;

  // صيغ عراقية شائعة:
  // 07XXXXXXXXX (11 digits) -> +9647XXXXXXXXX
  if (/^07[3-9]\d{8}$/.test(without00)) {
    return `+964${without00.slice(1)}`;
  }
  // 7XXXXXXXXX (10 digits) -> +9647XXXXXXXXX
  if (/^7[3-9]\d{8}$/.test(without00)) {
    return `+964${without00}`;
  }
  // 96407XXXXXXXXX (extra 0 after country code) -> +9647XXXXXXXXX
  if (/^96407[3-9]\d{8}$/.test(without00)) {
    return `+964${without00.slice(4)}`;
  }
  // 9647XXXXXXXXX (13 digits) -> +9647XXXXXXXXX
  if (/^9647[3-9]\d{8}$/.test(without00)) {
    return `+${without00}`;
  }

  // أرقام دولية صالحة صريحة (مثل +1... أو 00971...): 10-15 رقماً دولياً غير عراقي
  if (
    (hasLeadingPlus || digits.startsWith("00")) &&
    !without00.startsWith("964") &&
    /^[1-9]\d{9,14}$/.test(without00)
  ) {
    return `+${without00}`;
  }

  return null;
}

/**
 * يطبّع معرّف المرسِل القادم من WhatsApp Cloud API webhook (`msg.from`) إلى E.164 (`+...`).
 * Meta ترسل `from` دائماً كأرقام دولية بدون علامة `+` (مثل `964783...` أو `97150...` أو `1555...`).
 */
export function normalizeInboundWhatsAppId(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const direct = normalizeIraqiWhatsAppPhone(raw);
  if (direct) return direct;
  const digits = toAsciiDigits(String(raw)).replace(/\D/g, "");
  if (/^[1-9]\d{9,14}$/.test(digits)) {
    return `+${digits}`;
  }
  return null;
}
