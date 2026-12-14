/**
 * partyExposure — احتساب المسؤوليّة الماليّة لجهة توصيل (Slice DFP1، ٣٠/٨/٢٦).
 *
 * قرار المالك (٣٠/٨/٢٦): «قائمة المناديب تعرض ٤ أعمدة منفصلة» بدل عمود «بذمّتها» الملتبس.
 *
 * ⚠️ الأعمدة الأربعة **دلالياً منفصلة** — الخلط بينها كذّبت اللوحة على المالك ٣ أسابيع:
 *
 *   ١) نقد بيده              (cashInHand)          — نقدٌ **ماديّ** قبضه المندوب لم يُورَّد بعد
 *   ٢) طرود بالطريق         (parcelsInTransit)     — بضاعة سُلِّمت للمندوب لم تصل الزبون
 *   ٣) سُلِّم لم يُحصَّل      (deliveredUncollected) — العميل استلم لم يدفع (تسليم جزئيّ/مؤجَّل)
 *   ٤) أجور مستحقّة له      (feesOwedToThem)       — نحن مدينون له بأجور توصيل
 *   ٥) عجزٌ محمَّل عليه      (shortfallOwed)        — ذمّةٌ **غير نقديّة** على الجهة (نقدٌ لم يُحصَّل حُمِّل عليها)
 *
 * صافي المسؤوليّة (net) = 1 + 2 + 3 + 5 − 4 (كم هو مدينٌ لنا صافيةً).
 *
 * ⚠️ Codex #1012 P2 — **العجز ذمّةٌ لا نقدٌ ماديّ**: `SHORTFALL_ASSIGNED` يرفع عهدة الجهة
 * (`currentBalance` والدفتر معاً) تماماً كالنقد، لكنّه دَينٌ لم تقبضه قطّ. فُصِل عن العمود ١
 * («نقد بيده») إلى عمودٍ خامسٍ مستقلّ كي لا تُبنى قراراتُ الدرج على دَينٍ يظهر نقداً ماديّاً؛
 * والعهدةُ الكلّية (نقد + عجز) تبقى مصدرَ الحقيقة الذي يطابقه المخزَّن (`reconcileService`).
 *
 * هذه دالّة نقيّة (pure) — تأخذ مصفوفة قيود دفتر التوصيل + معطيات الطرود وتُنتج الأربعة.
 * لا استعلام DB. لا side effects. الغرض: قابلة للاختبار البسيط، ومستهلَكة سيرفر وعميل.
 *
 * م١ (PR-2/3، ٥/٩/٢٦): الخادم **يستدعي هذه الدالّة فعلاً** (`delivery/board.ts` و`parties.ts` و
 * `queries.ts`) بدل إعادة كتابة صيغها SQL — كانت ثلاثُ نسخٍ متوازية. والعمود ١ صار له مصدران
 * يُعرَضان معاً في الطرح الظلّيّ: المخزَّن (`currentBalance`) والمشتقّ من الدفتر
 * (`deriveCashInHandFromLedger`)، ومن يُقدَّم منهما في `net` يقرّره علَم `courierLedgerDerived`.
 * إشاراتُ الأجور تُقرأ من `DELIVERY_LEDGER_ENTRY_SIGN` (ثابتٌ واحد مع قاموس الدفتر) — انظر
 * `deliveryFeeLiabilityDelta` وقرارَ المالك المعلَّق على `FEE_REFUNDED` هناك.
 */

import Decimal from "decimal.js";
import {
  DELIVERY_CASH_CUSTODY_SIGN,
  DELIVERY_FEE_ENTRY_TYPES,
  deliveryFeeLiabilityDelta,
  type DeliveryFeeEntryType,
} from "./deliveryLedgerEntryType";

export type PartyExposureLedgerEntry = {
  entryType:
    | "COD_ASSIGNED"
    | "COD_COLLECTED"
    | "COD_REMITTED"
    | "COD_RETURNED"
    | "COD_RELEASED"
    | "COD_WRITTEN_OFF"
    | "SHORTFALL_ASSIGNED"
    | "SHORTFALL_SETTLED"
    | "FEE_EARNED"
    | "FEE_PAID"
    | "FEE_REFUNDED"
    | "FEE_OFFSET"
    | string; // نتساهل مع أنواعٍ لا نُقلّبها هنا
  amount: string | number;
};

/**
 * حالاتُ الطرد التي **بيد الجهة في السوق** (عمود «طرود بالطريق»): من الإسناد حتى إثبات الوصول.
 * ⚠️ Codex #1012 P2 — لزم أن تشمل `ACCEPTED`/`PICKED_UP`: لوحةُ الجهات (`board.ts`) تعدّها ضمن
 * الدلو «المُسنَد» بينما كان هذا المسند يقصر على `ASSIGNED`/`OUT_FOR_DELIVERY` وحدهما ⇒ طردٌ
 * قَبِله المندوب أو استلمه (عالي القيمة) يظهر في الدلو ويسقط من `net` — تبخيسٌ لمسؤوليّته.
 */
export const PARCEL_IN_TRANSIT_STATUSES = ["ASSIGNED", "ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY"] as const;

export type PartyExposureParcelSnapshot = {
  parcelStatus: "ASSIGNED" | "ACCEPTED" | "PICKED_UP" | "OUT_FOR_DELIVERY" | "DELIVERED" | "FAILED" | "RETURNED" | "CANCELLED" | string;
  moneyStatus: "UNSETTLED" | "PARTIAL" | "SETTLED" | "NOT_APPLICABLE" | string;
  codAmount: string | number;
  collectedAmount: string | number;
  counterSettledAmount?: string | number | null;
  /**
   * م١ (PR-2) — **ما تحمله الجهة من نقد هذا الطرد بحسب الدفتر** (Σ `DELIVERY_CASH_CUSTODY_SIGN`
   * لقيود الطرد: قُبض + عجزٌ مُحمَّل − وُرِّد − شُطب). لماذا لزم: `collectedAmount` عمودُ
   * **تخصيص التوريد** لا القبض — ختمُ التسليم من البوّابة يكتب `COD_COLLECTED` ويرفع العهدة
   * ولا يمسّه. فطردٌ سُلِّم وقُبض نقدُه ولم يُورَّد كان يُحسَب **مرّتين**: نقداً بيد الجهة
   * (العمود ١) **و**«سُلِّم لم يُحصَّل» (العمود ٣) بكامل قيمته — وصافي المسؤوليّة ضعفَ الحقيقة.
   * `null`/غياب = صفر (الصفوف القديمة بلا قيود قبض تبقى كما كانت: المتبقّي كلُّه غير محصَّل).
   */
  ledgerCustody?: string | number | null;
};

export type PartyExposureBreakdown = {
  /** ١) نقد بيده — من `deliveryParties.currentBalance` مباشرةً (مصدر الحقيقة القائم). */
  cashInHand: string;
  /** ٢) طرود بالطريق — Σ(codAmount) للطرود ASSIGNED/OUT_FOR_DELIVERY. */
  parcelsInTransit: string;
  /** ٣) سُلِّم لم يُحصَّل — Σ(codAmount − collectedAmount − counterSettledAmount) للطرود DELIVERED غير المسدَّدة. */
  deliveredUncollected: string;
  /** ٤) أجور مستحقّة للمندوب — Σ(FEE_EARNED − FEE_REFUNDED − FEE_PAID − FEE_OFFSET) مقصوصةً عند صفر. */
  feesOwedToThem: string;
  /**
   * ٥) عجزٌ محمَّل على الجهة — Σ SHORTFALL_ASSIGNED (ذمّةٌ غير نقديّة، Codex #1012 P2). يُفصَل عن
   * «نقد بيده» فلا يُعرَض دَينٌ نقداً ماديّاً؛ ويبقى داخل `net` (الجهة مدينةٌ لنا به فعلاً).
   */
  shortfallOwed: string;
  /** صافي المسؤوليّة على المندوب = 1 + 2 + 3 + 5 − 4 (موجب = مدينٌ لنا). */
  netResponsibility: string;
};

const toDec = (v: string | number | null | undefined): Decimal => {
  if (v == null || v === "") return new Decimal(0);
  try {
    const d = new Decimal(v);
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
};

const fmt = (d: Decimal): string =>
  d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

export function deriveCashInHandFromLedger(ledger: PartyExposureLedgerEntry[]): string {
  let cash = new Decimal(0);
  for (const e of ledger) {
    const sign = (DELIVERY_CASH_CUSTODY_SIGN as Record<string, 1 | -1 | undefined>)[e.entryType];
    if (sign == null) continue;
    cash = cash.plus(toDec(e.amount).times(sign));
  }
  return fmt(cash);
}

export function deriveShortfallOwedFromLedger(ledger: PartyExposureLedgerEntry[]): string {
  let owed = new Decimal(0);
  for (const e of ledger) {
    if (e.entryType === "SHORTFALL_ASSIGNED") owed = owed.plus(toDec(e.amount));
    if (e.entryType === "SHORTFALL_SETTLED") owed = owed.minus(toDec(e.amount));
  }
  return fmt(Decimal.max(0, owed));
}

export function computePartyExposure(input: {
  cashInHand: string | number;
  parcels: PartyExposureParcelSnapshot[];
  ledger: PartyExposureLedgerEntry[];
}): PartyExposureBreakdown {
  const cashInHand = toDec(input.cashInHand);

  let parcelsInTransit = new Decimal(0);
  let deliveredUncollected = new Decimal(0);
  for (const p of input.parcels) {
    const cod = toDec(p.codAmount);
    const collected = toDec(p.collectedAmount);
    const counter = toDec(p.counterSettledAmount ?? 0);
    if ((PARCEL_IN_TRANSIT_STATUSES as readonly string[]).includes(p.parcelStatus)) {
      const inTransitDue = Decimal.max(0, cod.minus(collected).minus(counter));
      parcelsInTransit = parcelsInTransit.plus(inTransitDue);
    } else if (
      p.parcelStatus === "DELIVERED" &&
      (p.moneyStatus === "UNSETTLED" || p.moneyStatus === "PARTIAL")
    ) {
      const custody = toDec(p.ledgerCustody ?? 0);
      const remaining = cod
        .minus(collected)
        .minus(counter)
        .minus(Decimal.max(0, custody));
      if (remaining.gt(0)) deliveredUncollected = deliveredUncollected.plus(remaining);
    }
  }

  let feesOwedRaw = new Decimal(0);
  for (const e of input.ledger) {
    if (!(DELIVERY_FEE_ENTRY_TYPES as readonly string[]).includes(e.entryType)) continue;
    const sign = deliveryFeeLiabilityDelta(e.entryType as DeliveryFeeEntryType);
    feesOwedRaw = feesOwedRaw.plus(toDec(e.amount).times(sign));
  }
  const feesOwedToThem = Decimal.max(0, feesOwedRaw);

  const shortfallOwed = toDec(deriveShortfallOwedFromLedger(input.ledger));
  const physicalCashInHand = cashInHand.minus(shortfallOwed);

  const netResponsibility = physicalCashInHand
    .plus(parcelsInTransit)
    .plus(deliveredUncollected)
    .plus(shortfallOwed)
    .minus(feesOwedToThem);

  return {
    cashInHand: fmt(physicalCashInHand),
    parcelsInTransit: fmt(parcelsInTransit),
    deliveredUncollected: fmt(deliveredUncollected),
    feesOwedToThem: fmt(feesOwedToThem),
    shortfallOwed: fmt(shortfallOwed),
    netResponsibility: fmt(netResponsibility),
  };
}

/**
 * تسميات عربية للعرض في الواجهة — مصدر الحقيقة الوحيد. أيّ شاشة تُعرِّف نصّاً محلّياً
 * تكسر اتّساق تسمية الأعمدة عبر الشاشات (نفس بلاء 7 قواميس invoiceStatus).
 *
 * Slice DFP2 (٣١/٨/٢٦): إزالة التشكيل — الفحص البصريّ أظهر أنّ خطّ الواجهة (Cairo/Tajawal)
 * يرسم «مُ + كلمة» + تشكيل كأنّه «ف + كلمة» في حجم < 14px، فيقرأ الكاشير المصطلحات خاطئةً
 * («سُلِّم» ⇒ «شلَم»، «المُحصَّل» ⇒ «الفَحصل»). النسخة الأدبيّة الكاملة بتشكيلٍ في `deliveryTerminology.prose`.
 */
export const PARTY_EXPOSURE_LABEL_AR = Object.freeze({
  cashInHand:           "نقد بيده",
  parcelsInTransit:     "طرود بالطريق",
  deliveredUncollected: "سلم لم يحصل",
  feesOwedToThem:       "أجور له",
  shortfallOwed:        "عجز عليه",
  netResponsibility:    "صافي المسؤولية",
} as const);

/** توكينات لونيّة موصى بها لكل عمود (المستهلك يترجم إلى `var(--sem-*)`). */
export const PARTY_EXPOSURE_COLOR_TOKEN = Object.freeze({
  cashInHand:           "neutral",  // نقدٌ عاديّ يُنتَظر تسويته
  parcelsInTransit:     "warning",  // بضاعة في السوق — تحذير
  deliveredUncollected: "danger",   // سُلِّم بلا قبض — خطر أعلى
  feesOwedToThem:       "positive", // نحن ندين له — إشارة إيجابيّة من منظوره
  shortfallOwed:        "danger",   // دَينُ عجزٍ عليه — خطر (لا يُخلَط بالنقد الماديّ)
  netResponsibility:    "primary",  // الرقم الحاسم — إبراز رئيسيّ
} as const);
