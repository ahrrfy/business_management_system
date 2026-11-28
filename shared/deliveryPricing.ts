/**
 * حسابُ أجرة التوصيل من قواعد `deliveryPricingRules` — الحسابيّة نقيّةٌ عميلاً وخادماً.
 *
 * الأنماط المدعومة الآن (Slice 7، ٢٨/٨/٢٦، هجرة 0279):
 *   • `FLAT_FEE`   — رسمٌ ثابتٌ للمنطقة (النمط المشروع الوحيد في البذرة).
 *   • `PER_KM`     — baseFee + (perKmFee × كم). ⚙️ الحقلُ مُهيَّأ في المخطّط، غيرُ مُستَعمل بعد.
 *   • `WEIGHT`     — baseFee + (perKgFee × كغم). نفس الوضع.
 *
 * قواعدُ الحدود: `minFee`/`maxFee` اختياريّة — تُطبَّق بعد الحساب لِتُقصى الطرفيّة.
 *
 * **fallback:** إن لم يجد قاعدةً نشطة، يُرجع `null` — على المستهلك عرض الرجوع لـ`governorates.ts`
 * (السلوك القديم) أو رفض الطلب صراحةً بدل تسعيرٍ صامتٍ خاطئ.
 */

import Decimal from "decimal.js";

export interface DeliveryPricingRuleInput {
  id: number;
  branchId?: number | null;
  ruleType: string;
  baseFee: string | number;
  perKmFee?: string | number | null;
  perKgFee?: string | number | null;
  minFee?: string | number | null;
  maxFee?: string | number | null;
  isActive: boolean;
}

export interface DeliveryQuoteContext {
  distanceKm?: number | null;
  weightKg?: number | null;
}

export interface DeliveryQuote {
  fee: number;
  ruleId: number;
  breakdown: {
    baseFee: number;
    distanceFee?: number;
    weightFee?: number;
    minApplied?: boolean;
    maxApplied?: boolean;
  };
}

const toDec = (v: string | number | null | undefined): Decimal => {
  if (v == null || v === "") return new Decimal(0);
  try {
    const d = new Decimal(v);
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
};

export function computeDeliveryFee(
  rules: DeliveryPricingRuleInput[],
  ctx: DeliveryQuoteContext = {},
): DeliveryQuote | null {
  const active = rules
    .filter((r) => r.isActive)
    .sort((a, b) => (a.branchId != null ? 0 : 1) - (b.branchId != null ? 0 : 1));
  if (active.length === 0) return null;
  const rule = active[0]!;

  const baseDec = toDec(rule.baseFee);
  let feeDec = baseDec;
  const breakdown: DeliveryQuote["breakdown"] = { baseFee: baseDec.toDecimalPlaces(2).toNumber() };

  if (rule.ruleType === "PER_KM" && ctx.distanceKm != null && ctx.distanceKm > 0) {
    const distanceDec = toDec(rule.perKmFee).times(new Decimal(ctx.distanceKm));
    feeDec = feeDec.plus(distanceDec);
    breakdown.distanceFee = distanceDec.toDecimalPlaces(2).toNumber();
  }

  if (rule.ruleType === "WEIGHT" && ctx.weightKg != null && ctx.weightKg > 0) {
    const weightDec = toDec(rule.perKgFee).times(new Decimal(ctx.weightKg));
    feeDec = feeDec.plus(weightDec);
    breakdown.weightFee = weightDec.toDecimalPlaces(2).toNumber();
  }

  const minDec = rule.minFee != null && rule.minFee !== "" ? toDec(rule.minFee) : null;
  if (minDec != null && feeDec.lt(minDec)) {
    feeDec = minDec;
    breakdown.minApplied = true;
  }

  const maxDec = rule.maxFee != null && rule.maxFee !== "" ? toDec(rule.maxFee) : null;
  if (maxDec != null && feeDec.gt(maxDec)) {
    feeDec = maxDec;
    breakdown.maxApplied = true;
  }

  return { fee: feeDec.toDecimalPlaces(2).toNumber(), ruleId: rule.id, breakdown };
}
