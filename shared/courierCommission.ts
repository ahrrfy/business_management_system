/**
 * حسابُ عمولة جهة التوصيل من قواعد `courierCommissionRules` — نقيّةٌ عميلاً وخادماً.
 *
 * الأنماط المدعومة (Slice 8، ٢٨/٨/٢٦، هجرة 0280):
 *   • `FLAT_PER_DELIVERY`  — flatAmount لكلّ إرساليّة (أشيع نموذج في العراق).
 *   • `PERCENT_OF_FEE`     — percentValue% من أجرة التوصيل نفسها.
 *   • `PERCENT_OF_ORDER`   — percentValue% من قيمة الطلب المُحصَّل (COD).
 *   • `HYBRID`             — flatAmount + (percentValue% × أجرة التوصيل).
 *
 * `minGuarantee`/`maxCap` تُطبَّق بعد الحساب. الاختيار: أوّلُ قاعدةٍ نشطة (تصميم قاعدةٍ لكلّ جهة).
 *
 * ⚠️ لا استهلاكَ ماليٌّ في هذه الشريحة — الدالّة جاهزةٌ لاستعمالٍ لاحق (auto-posting/auto-settlement).
 */

import Decimal from "decimal.js";

export interface CourierCommissionRuleInput {
  id: number;
  partyId?: number | null;
  branchId?: number | null;
  ruleType: string;
  flatAmount?: string | number | null;
  percentValue?: string | number | null;
  minGuarantee?: string | number | null;
  maxCap?: string | number | null;
  isActive: boolean;
  effectiveFrom?: Date | string | null;
  effectiveTo?: Date | string | null;
}

export interface CommissionContext {
  /** أجرة التوصيل المستحقّة على الطلب (deliveryFee على الفاتورة). */
  deliveryFee?: number | null;
  /** إجماليّ الطلب المحصَّل (invoice.total) — لـPERCENT_OF_ORDER. */
  orderTotal?: number | null;
  /** فرع الإرسالية (اختياري؛ يُطابق القواعد الخاصّة بالفرع ثم القواعد العامّة branchId = null). */
  branchId?: number | null;
  /** تاريخ التسليم/الإرسالية لمطابقة نافذة السريان (effectiveFrom <= date <= effectiveTo). */
  deliveryDate?: Date | string | null;
}

export interface CommissionQuote {
  commission: number;
  ruleId: number;
  breakdown: {
    flatPart?: number;
    percentPart?: number;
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

const round2Num = (d: Decimal): number => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

const specificityRank = (r: CourierCommissionRuleInput): number =>
  (r.partyId != null ? 0 : 2) + (r.branchId != null ? 0 : 1);

function toTimestamp(v: Date | string | null | undefined): number | null {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
}

export function computeCourierCommission(
  rules: CourierCommissionRuleInput[],
  ctx: CommissionContext = {},
): CommissionQuote | null {
  const refTime = toTimestamp(ctx.deliveryDate) ?? Date.now();
  const active = rules
    .filter((r) => {
      if (!r.isActive) return false;
      if (ctx.branchId != null && r.branchId != null && Number(r.branchId) !== Number(ctx.branchId)) {
        return false;
      }
      if (refTime != null) {
        const fromTs = toTimestamp(r.effectiveFrom);
        const toTs = toTimestamp(r.effectiveTo);
        if (fromTs != null && refTime < fromTs) return false;
        if (toTs != null && refTime > toTs) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const rankDiff = specificityRank(a) - specificityRank(b);
      if (rankDiff !== 0) return rankDiff;
      const fromDiff = (toTimestamp(b.effectiveFrom) ?? -Infinity) - (toTimestamp(a.effectiveFrom) ?? -Infinity);
      if (fromDiff !== 0) return fromDiff;
      return Number(b.id) - Number(a.id);
    });
  if (active.length === 0) return null;
  const rule = active[0]!;

  const flat = toDec(rule.flatAmount);
  const pct = toDec(rule.percentValue);
  const fee = toDec(ctx.deliveryFee);
  const orderTotal = toDec(ctx.orderTotal);

  let commissionDec = new Decimal(0);
  const breakdown: CommissionQuote["breakdown"] = {};

  switch (rule.ruleType) {
    case "FLAT_PER_DELIVERY":
      commissionDec = flat;
      breakdown.flatPart = round2Num(flat);
      break;
    case "PERCENT_OF_FEE": {
      const p = pct.div(100).times(fee);
      commissionDec = p;
      breakdown.percentPart = round2Num(p);
      break;
    }
    case "PERCENT_OF_ORDER": {
      const p = pct.div(100).times(orderTotal);
      commissionDec = p;
      breakdown.percentPart = round2Num(p);
      break;
    }
    case "HYBRID": {
      const p = pct.div(100).times(fee);
      commissionDec = flat.plus(p);
      breakdown.flatPart = round2Num(flat);
      breakdown.percentPart = round2Num(p);
      break;
    }
    default:
      return null;
  }

  const minG = rule.minGuarantee != null && rule.minGuarantee !== "" ? toDec(rule.minGuarantee) : null;
  if (minG != null && commissionDec.lt(minG)) {
    commissionDec = minG;
    breakdown.minApplied = true;
  }

  const maxC = rule.maxCap != null && rule.maxCap !== "" ? toDec(rule.maxCap) : null;
  if (maxC != null && commissionDec.gt(maxC)) {
    commissionDec = maxC;
    breakdown.maxApplied = true;
  }

  return { commission: round2Num(commissionDec), ruleId: rule.id, breakdown };
}
