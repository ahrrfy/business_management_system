/**
 * مكتبة الهاتف المشتركة (T3.1 — بنك جهات الاتصال). تُنقَل هنا دالة التطبيع التي كانت محصورة في
 * `onlineOrderService.ts` (normalizeStorePhone) لتُشارَك بين مسار المتجر (يستمرّ عبر إعادة تصدير
 * `normalizeStorePhone` بلا تغيير سلوكي — راجع تعليقها هناك) وخدمتَي العميل/المورّد
 * (customerService/supplierService) عند إنشاء/تعديل هاتف — حتى تتلاقى كل صِيَغ نفس الرقم
 * («07701234567»/«+9647701234567»/«00964…») على سِجلٍّ واحد بدل تكرار الطرف.
 */
import { digitsArabicToLatin } from "../../shared/numberNormalize";
import { phoneMatchSuffix } from "./similarMatch";

/** يحول الأرقام العربية والفارسية إلى ASCII قبل أي تحقق أو تطبيع. */
export function toAsciiPhoneDigits(raw: string): string {
  return digitsArabicToLatin(raw).replace(/\D/g, "");
}

/**
 * رقم موبايل عراقي صارم لمسار الاستقبال.
 * يقبل 07xxxxxxxxx أو +9647xxxxxxxxx أو 009647xxxxxxxxx ويعيد E.164 واحدة.
 * لا يُستعمل هذا الحارس في الاستيرادات القديمة المتسامحة؛ هو عقد هوية العميل في الكاشير فقط.
 */
export function canonicalIraqiMobile(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  let digits = toAsciiPhoneDigits(raw);
  if (digits.startsWith("00964")) digits = digits.slice(2);
  if (/^96407\d{9}$/.test(digits)) return `+964${digits.slice(4)}`;
  if (/^07\d{9}$/.test(digits)) return `+964${digits.slice(1)}`;
  if (/^9647\d{9}$/.test(digits)) return `+${digits}`;
  return null;
}

/** الصيغة المحلية ذات ١١ رقماً للعرض داخل خانات الاستقبال. */
export function iraqiMobileLocal(raw: string | null | undefined): string | null {
  const canonical = canonicalIraqiMobile(raw);
  return canonical ? `0${canonical.slice(4)}` : null;
}

/**
 * تطبيع رقم عراقي إلى صيغة E.164 قانونية واحدة (+964…). يزيل صفر البادئة المحلية الزائد بعد مفتاح
 * الدولة (+96407… / 0096407… / 96407… ⇒ +9647…) حتى لا تنقسم ذمة الزبون بين سجلّين.
 */
export function normalizeIraqPhoneE164(raw: string): string {
  const originalTrimmed = raw.trim();
  const normalized = digitsArabicToLatin(originalTrimmed);
  let s = normalized.replace(/[\s\-()]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (s.startsWith("+")) {
    const digits = s.slice(1).replace(/\D/g, "");
    if (!digits) return originalTrimmed;
    if (/^9640[1-9]\d{7,9}$/.test(digits)) {
      return `+964${digits.slice(4)}`;
    }
    return "+" + digits;
  }
  const digits = s.replace(/\D/g, "");
  if (!digits) return originalTrimmed;
  if (/^9640[1-9]\d{7,9}$/.test(digits)) return `+964${digits.slice(4)}`;
  if (digits.startsWith("964")) return "+" + digits;
  if (digits.startsWith("0")) return "+964" + digits.slice(1);
  return "+964" + digits;
}

/**
 * يوسّع رقم الهاتف المطبّع (+964…) ليشمل الصيغ التراثية المخزّنة سابقاً قبل توحيد إزالة الصفر الزائد
 * (+96407… والـ 07… المحلية) حتى تكتشف فحوص التكرار السجلات القديمة وتمنع شطر ذمة الزبون أو المورّد.
 */
export function expandIraqPhoneLookupForms(phone: string): string[] {
  const trimmed = phone.trim();
  if (!trimmed) return [];
  const canonical = normalizeIraqPhoneE164(trimmed);
  const forms = new Set<string>([trimmed, canonical]);
  if (/^\+964[1-9]\d{7,9}$/.test(canonical)) {
    const nationalNoZero = canonical.slice(4);
    forms.add(`+9640${nationalNoZero}`);
    forms.add(`0${nationalNoZero}`);
    forms.add(`964${nationalNoZero}`);
    forms.add(`9640${nationalNoZero}`);
  }
  return Array.from(forms);
}

/**
 * لاحقة آخر ١٠ أرقام من هاتف بأي صيغة كتابة — غلاف رقيق حول `similarMatch.phoneMatchSuffix`
 * (لا تكرار منطق؛ هي مصدر الحقيقة الوحيد لمطابقة الهاتف بالتشابه). `null` لمدخل بلا أرقام كافية.
 */
export function phoneSuffix10(raw: string | null | undefined): string | null {
  return phoneMatchSuffix(raw);
}
