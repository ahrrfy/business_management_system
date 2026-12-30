/**
 * محافظات العراق + أجرة توصيل تقديرية (د.ع) — المصدر **الوحيد** المشترك:
 *  • العميل: عرض قائمة المحافظات وتقدير الأجرة عند الطلب (client/src/pages/Storefront).
 *  • الخادم: حساب الأجرة **المُلزِم** المخزَّن على الطلب (server/services/onlineOrderService).
 *
 * الأجرة هنا **تقديرية للعرض**؛ الأجرة الفعلية يثبّتها الموظف عند الإسناد للتوصيل (شريحة ٤).
 * ١٨ محافظة — عدّلها بحرّية (المالك).
 */
export interface Governorate {
  id: string;
  name: string;
  /** أجرة توصيل تقديرية بالدينار العراقي (عدد صحيح). */
  deliveryFee: number;
}

export const GOVERNORATES: Governorate[] = [
  { id: "baghdad_amiriya", name: "بغداد - العامرية", deliveryFee: 2000 },
  { id: "baghdad", name: "بغداد", deliveryFee: 5000 },
  { id: "basra", name: "البصرة", deliveryFee: 8000 },
  { id: "nineveh", name: "نينوى (الموصل)", deliveryFee: 8000 },
  { id: "erbil", name: "أربيل", deliveryFee: 8000 },
  { id: "sulaymaniyah", name: "السليمانية", deliveryFee: 8000 },
  { id: "duhok", name: "دهوك", deliveryFee: 8000 },
  { id: "kirkuk", name: "كركوك", deliveryFee: 8000 },
  { id: "diyala", name: "ديالى (بعقوبة)", deliveryFee: 7000 },
  { id: "anbar", name: "الأنبار (الرمادي)", deliveryFee: 8000 },
  { id: "babil", name: "بابل (الحلة)", deliveryFee: 6000 },
  { id: "karbala", name: "كربلاء", deliveryFee: 7000 },
  { id: "najaf", name: "النجف", deliveryFee: 7000 },
  { id: "qadisiyah", name: "القادسية (الديوانية)", deliveryFee: 7000 },
  { id: "muthanna", name: "المثنى (السماوة)", deliveryFee: 8000 },
  { id: "dhiqar", name: "ذي قار (الناصرية)", deliveryFee: 8000 },
  { id: "maysan", name: "ميسان (العمارة)", deliveryFee: 8000 },
  { id: "wasit", name: "واسط (الكوت)", deliveryFee: 7000 },
  { id: "saladin", name: "صلاح الدين (تكريت)", deliveryFee: 7000 },
];

export const GOVERNORATE_IDS = GOVERNORATES.map((g) => g.id) as [string, ...string[]];

export function governorateById(id: string): Governorate | undefined {
  return GOVERNORATES.find((g) => g.id === id);
}

/** أجرة التوصيل التقديرية لمحافظة (٠ إن لم تُعرَف — لا رمي). */
export function deliveryFeeFor(id: string): number {
  return governorateById(id)?.deliveryFee ?? 0;
}

/** هل المحافظة تابعة لبغداد (بغداد المركز أو العامرية أو أي نطاق بغدادي)؟ */
export function isBaghdadGovernorate(id: string | null | undefined): boolean {
  if (!id) return false;
  const trimmed = id.trim().toLowerCase();
  return (
    trimmed === "baghdad" ||
    trimmed === "baghdad_amiriya" ||
    trimmed.startsWith("baghdad_") ||
    trimmed.startsWith("baghdad-") ||
    trimmed === "بغداد" ||
    trimmed.startsWith("بغداد")
  );
}

/**
 * يستخلص أول محافظة بادئة في نص العنوان ويزيل تكرار بادئات المحافظات المتراكمة
 * (مثل "البصرة - بغداد - الكرادة" -> { detectedGov: "basra", cleanAddress: "الكرادة" }).
 */
export function stripLeadingGovernoratePrefixes(addr: string | null | undefined): {
  detectedGov: string;
  cleanAddress: string;
} {
  let rest = (addr ?? "").trim();
  let firstDetected = "";
  const sorted = [...GOVERNORATES].sort((a, b) => b.name.length - a.name.length);
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  while (rest) {
    let matched: Governorate | undefined;
    for (const g of sorted) {
      const aliasParts = g.name.match(/^(.+?)\s*\((.+?)\)$/);
      const candidates = aliasParts
        ? [g.name, aliasParts[1]!.trim(), aliasParts[2]!.trim()]
        : [g.name];
      for (const label of candidates) {
        const dashMatch = new RegExp(`^${escapeRe(label)}\\s*[-—،]\\s*`).exec(rest);
        if (dashMatch) {
          matched = g;
          rest = rest.slice(dashMatch[0].length).trim();
          break;
        }
        if (rest === label) {
          matched = g;
          rest = "";
          break;
        }
      }
      if (matched) break;
    }
    if (!matched) break;
    if (!firstDetected) firstDetected = matched.id;
  }
  return { detectedGov: firstDetected, cleanAddress: rest };
}

/** ينسّق العنوان للعرض أو للمستندات التي لا تملك عمود محافظة مستقل دون تكرار اسم المحافظة. */
export function formatAddressWithGovernorate(
  governorateId: string | null | undefined,
  address: string | null | undefined,
): string | null {
  const raw = (address ?? "").trim();
  const parsed = stripLeadingGovernoratePrefixes(raw);
  const effGovId = governorateId?.trim() || parsed.detectedGov;
  const govName = effGovId ? governorateById(effGovId)?.name ?? null : null;
  const clean = parsed.cleanAddress;
  if (govName && clean) {
    return clean.startsWith(govName) ? clean : `${govName} - ${clean}`;
  }
  return clean || govName || (raw || null);
}

