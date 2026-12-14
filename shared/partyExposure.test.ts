import { describe, it, expect } from "vitest";
import {
  computePartyExposure,
  deriveCashInHandFromLedger,
  deriveShortfallOwedFromLedger,
  PARTY_EXPOSURE_LABEL_AR,
  PARTY_EXPOSURE_COLOR_TOKEN,
  type PartyExposureParcelSnapshot,
  type PartyExposureLedgerEntry,
} from "./partyExposure";
import {
  DELIVERY_CASH_CUSTODY_SIGN,
  DELIVERY_FEE_ENTRY_TYPES,
  DELIVERY_LEDGER_ENTRY_SIGN,
} from "./deliveryLedgerEntryType";

describe("deriveCashInHandFromLedger — النقد بيد الجهة من الدفتر (م١ PR-2/3)", () => {
  it("يحسب تحصيل/عجز العهدة ويطرح التوريد والمرتجع وتسوية العجز دون COD_RELEASED", () => {
    const cash = deriveCashInHandFromLedger([
      { entryType: "COD_ASSIGNED", amount: "9999" },
      { entryType: "COD_COLLECTED", amount: "5000" },
      { entryType: "SHORTFALL_ASSIGNED", amount: "500" },
      { entryType: "COD_REMITTED", amount: "3000" },
      { entryType: "COD_RETURNED", amount: "100" },
      { entryType: "COD_WRITTEN_OFF", amount: "200" },
      { entryType: "SHORTFALL_SETTLED", amount: "100" },
      { entryType: "COD_RELEASED", amount: "9999" },
      { entryType: "COD_RECOVERED", amount: "9999" },
      { entryType: "FEE_EARNED", amount: "9999" },
    ]);
    expect(cash).toBe("2100.00");
  });

  it("إشاراتُها هي عينُ إشارات الجدول العامّ على أنواع النقد (ثابتٌ واحد لا نسخة)", () => {
    for (const [entryType, sign] of Object.entries(DELIVERY_CASH_CUSTODY_SIGN)) {
      expect(sign, entryType).toBe(DELIVERY_LEDGER_ENTRY_SIGN[entryType as keyof typeof DELIVERY_LEDGER_ENTRY_SIGN]);
    }
  });

  it("خطّيّة: مجاميعُ الأنواع المُجمَّعة تُنتج ما تُنتجه القيود مفرَّقة", () => {
    const detailed = deriveCashInHandFromLedger([
      { entryType: "COD_COLLECTED", amount: "1000" },
      { entryType: "COD_COLLECTED", amount: "2500.5" },
      { entryType: "COD_REMITTED", amount: "700" },
    ]);
    const aggregated = deriveCashInHandFromLedger([
      { entryType: "COD_COLLECTED", amount: "3500.5" },
      { entryType: "COD_REMITTED", amount: "700" },
    ]);
    expect(detailed).toBe(aggregated);
  });
});

describe("computePartyExposure — العمود ٣ لا يحسب الطرد المقبوض غير المورَّد مرّتين (م١ PR-2)", () => {
  it("طردٌ سُلِّم وقُبض نقدُه كاملاً (عهدةُ الطرد في الدفتر = COD) ⇒ صفر «سُلِّم لم يُحصَّل»", () => {
    const r = computePartyExposure({
      cashInHand: "2000",
      parcels: [{ parcelStatus: "DELIVERED", moneyStatus: "UNSETTLED", codAmount: "2000", collectedAmount: "0", ledgerCustody: "2000" }],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("0.00");
    expect(r.netResponsibility).toBe("2000.00");
  });

  it("تحصيلٌ جزئيّ من الكشف: المتبقّي على الزبون = COD − ما قبضته الجهة", () => {
    const r = computePartyExposure({
      cashInHand: "1200",
      parcels: [{ parcelStatus: "DELIVERED", moneyStatus: "UNSETTLED", codAmount: "2000", collectedAmount: "0", ledgerCustody: "1200" }],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("800.00");
    expect(r.netResponsibility).toBe("2000.00");
  });

  it("الصفوف القديمة بلا قيود قبض (ledgerCustody غائب) تبقى كما كانت: المتبقّي كلُّه غير محصَّل", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [{ parcelStatus: "DELIVERED", moneyStatus: "PARTIAL", codAmount: "2000", collectedAmount: "500" }],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("1500.00");
  });
});

const mkParcel = (over: Partial<PartyExposureParcelSnapshot> = {}): PartyExposureParcelSnapshot => ({
  parcelStatus: "ASSIGNED",
  moneyStatus: "UNSETTLED",
  codAmount: "0",
  collectedAmount: "0",
  counterSettledAmount: null,
  ...over,
});

const mkLedger = (over: Partial<PartyExposureLedgerEntry> = {}): PartyExposureLedgerEntry => ({
  entryType: "COD_ASSIGNED",
  amount: "0",
  ...over,
});

describe("computePartyExposure — العمود ١: نقد بيده", () => {
  it("يعكس currentBalance حرفياً (لا حساب)", () => {
    const r = computePartyExposure({ cashInHand: "12500.5", parcels: [], ledger: [] });
    expect(r.cashInHand).toBe("12500.50");
  });

  it("صفر إن كان الرصيد فارغاً", () => {
    const r = computePartyExposure({ cashInHand: 0, parcels: [], ledger: [] });
    expect(r.cashInHand).toBe("0.00");
  });

  it("لا ينخدع بقيمة نصّيّة غير رقميّة", () => {
    const r = computePartyExposure({ cashInHand: "abc" as never, parcels: [], ledger: [] });
    expect(r.cashInHand).toBe("0.00");
  });
});

describe("computePartyExposure — العمود ٢: طرود بالطريق", () => {
  it("يجمع codAmount للطرود ASSIGNED", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "10000" }),
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "25000" }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("35000.00");
  });

  it("يشمل OUT_FOR_DELIVERY أيضاً", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "10000" }),
        mkParcel({ parcelStatus: "OUT_FOR_DELIVERY", codAmount: "5000" }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("15000.00");
  });

  it("يستبعد DELIVERED / FAILED / RETURNED / CANCELLED", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "DELIVERED", codAmount: "100000" }),
        mkParcel({ parcelStatus: "FAILED", codAmount: "50000" }),
        mkParcel({ parcelStatus: "RETURNED", codAmount: "30000" }),
        mkParcel({ parcelStatus: "CANCELLED", codAmount: "20000" }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("0.00");
  });

  it("LM-07: يطرح counterSettledAmount من الطرود بالطريق عندما يسدد الزبون بالبطاقة للمكتبة", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({
          parcelStatus: "OUT_FOR_DELIVERY",
          codAmount: "45000",
          counterSettledAmount: "45000",
        }),
        mkParcel({
          parcelStatus: "OUT_FOR_DELIVERY",
          codAmount: "50000",
          counterSettledAmount: "30000",
        }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("20000.00");
  });
});

describe("computePartyExposure — العمود ٣: سُلِّم لم يُحصَّل", () => {
  it("يجمع المتبقّي للطرود DELIVERED مع moneyStatus UNSETTLED/PARTIAL", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "UNSETTLED", codAmount: "10000", collectedAmount: "0" }),
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "PARTIAL", codAmount: "20000", collectedAmount: "5000" }),
      ],
      ledger: [],
    });
    // 10000 + (20000 − 5000) = 25000
    expect(r.deliveredUncollected).toBe("25000.00");
  });

  it("يخصم counterSettledAmount من المتبقّي", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "PARTIAL", codAmount: "10000", collectedAmount: "3000", counterSettledAmount: "2000" }),
      ],
      ledger: [],
    });
    // 10000 − 3000 − 2000 = 5000
    expect(r.deliveredUncollected).toBe("5000.00");
  });

  it("يستبعد SETTLED (سُدِّد كاملاً)", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "SETTLED", codAmount: "10000", collectedAmount: "10000" }),
      ],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("0.00");
  });

  it("لا يعطي متبقٍّ سالباً (over-collection يُعامَل صفراً في هذا العمود)", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "PARTIAL", codAmount: "10000", collectedAmount: "12000" }),
      ],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("0.00");
  });

  it("يستبعد الطرود ASSIGNED من هذا العمود (تنتمي للعمود ٢)", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "10000" }),
      ],
      ledger: [],
    });
    expect(r.deliveredUncollected).toBe("0.00");
  });
});

describe("computePartyExposure — العمود ٤: أجور مستحقّة له", () => {
  it("FEE_EARNED يزيد الأجور", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [],
      ledger: [
        mkLedger({ entryType: "FEE_EARNED", amount: "3000" }),
        mkLedger({ entryType: "FEE_EARNED", amount: "2000" }),
      ],
    });
    expect(r.feesOwedToThem).toBe("5000.00");
  });

  it("FEE_PAID و FEE_OFFSET يخصمان من الأجور", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [],
      ledger: [
        mkLedger({ entryType: "FEE_EARNED", amount: "10000" }),
        mkLedger({ entryType: "FEE_PAID", amount: "3000" }),
        mkLedger({ entryType: "FEE_OFFSET", amount: "2000" }),
      ],
    });
    expect(r.feesOwedToThem).toBe("5000.00");
  });

  it("إشاراتُ الأجور تُقرأ من الثابت الواحد DELIVERY_LEDGER_ENTRY_SIGN — لا قائمةَ محلّية", () => {
    // م١ (PR-2): كانت هنا قائمةٌ محلّية تطرح FEE_REFUNDED بينما جدولُ الدفتر يعطيها -1 (رفعٌ لما
    // ندين به). المعنى قرارُ مالكٍ معلَّق (`deliveryLedgerEntryType.ts`)، والمحروسُ هنا أنّ
    // المصدرَين لا يفترقان: كلُّ نوعِ أجرةٍ يؤثّر في العمود الرابع بعكس إشارته في الجدول تماماً.
    for (const entryType of DELIVERY_FEE_ENTRY_TYPES) {
      const r = computePartyExposure({
        cashInHand: 0,
        parcels: [],
        ledger: [mkLedger({ entryType: "FEE_EARNED", amount: "10000" }), mkLedger({ entryType, amount: "2000" })],
      });
      // أثرُ النوع في «ما ندين به» = عكسُ إشارته في الجدول (ما يرفع دَينَها لنا يخفض دَينَنا لها).
      const expected = 10000 - DELIVERY_LEDGER_ENTRY_SIGN[entryType] * 2000;
      expect(r.feesOwedToThem, entryType).toBe(expected.toFixed(2));
    }
  });

  it("لا يعطي أجراً سالباً (الفائض يُقصّ عند صفر لأنّ الجهة لا تدين لنا بأجر مقصوصاً)", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [],
      ledger: [
        mkLedger({ entryType: "FEE_EARNED", amount: "1000" }),
        mkLedger({ entryType: "FEE_PAID", amount: "5000" }), // زائد عن المستحقّ
      ],
    });
    expect(r.feesOwedToThem).toBe("0.00");
  });

  it("يتجاهل قيود COD_* في احتساب الأجور", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [],
      ledger: [
        mkLedger({ entryType: "COD_ASSIGNED", amount: "50000" }),
        mkLedger({ entryType: "COD_COLLECTED", amount: "50000" }),
        mkLedger({ entryType: "COD_REMITTED", amount: "50000" }),
        mkLedger({ entryType: "FEE_EARNED", amount: "3000" }),
      ],
    });
    expect(r.feesOwedToThem).toBe("3000.00");
  });
});

describe("computePartyExposure — صافي المسؤوليّة (الحسبة النهائيّة)", () => {
  it("net = cash + in_transit + delivered_uncollected − fees_owed", () => {
    const r = computePartyExposure({
      cashInHand: "15000",
      parcels: [
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "20000" }),
        mkParcel({ parcelStatus: "DELIVERED", moneyStatus: "PARTIAL", codAmount: "10000", collectedAmount: "3000" }),
      ],
      ledger: [
        mkLedger({ entryType: "FEE_EARNED", amount: "5000" }),
        mkLedger({ entryType: "FEE_PAID", amount: "2000" }),
      ],
    });
    // 15000 + 20000 + 7000 − 3000 = 39000
    expect(r.cashInHand).toBe("15000.00");
    expect(r.parcelsInTransit).toBe("20000.00");
    expect(r.deliveredUncollected).toBe("7000.00");
    expect(r.feesOwedToThem).toBe("3000.00");
    expect(r.netResponsibility).toBe("39000.00");
  });

  it("net قد يكون سالباً إن كانت أجور المندوب أكبر من مسؤوليّته الأخرى", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [],
      ledger: [
        mkLedger({ entryType: "FEE_EARNED", amount: "10000" }),
      ],
    });
    expect(r.netResponsibility).toBe("-10000.00");
  });

  it("جهةٌ فارغةٌ تماماً: كلّ الأعمدة صفر", () => {
    const r = computePartyExposure({ cashInHand: 0, parcels: [], ledger: [] });
    expect(r.cashInHand).toBe("0.00");
    expect(r.parcelsInTransit).toBe("0.00");
    expect(r.deliveredUncollected).toBe("0.00");
    expect(r.feesOwedToThem).toBe("0.00");
    expect(r.netResponsibility).toBe("0.00");
  });
});

// ─── Codex #1012 P2 — العجزُ ذمّةٌ لا نقدٌ ماديّ (العمود الخامس) ───────────────────────────────
describe("computePartyExposure — العمود ٥: عجزٌ محمَّل (ذمّةٌ غير نقديّة، لا نقدٌ بيده)", () => {
  it("deriveShortfallOwedFromLedger يعرض العجز القائم بعد تسوية المرتجع", () => {
    const owed = deriveShortfallOwedFromLedger([
      { entryType: "COD_COLLECTED", amount: "5000" },
      { entryType: "SHORTFALL_ASSIGNED", amount: "300" },
      { entryType: "SHORTFALL_ASSIGNED", amount: "200" },
      { entryType: "SHORTFALL_SETTLED", amount: "125" },
      { entryType: "COD_REMITTED", amount: "5000" },
      { entryType: "FEE_EARNED", amount: "1000" },
    ]);
    expect(owed).toBe("375.00");
  });

  it("العجز يُطرح من «نقد بيده» ويظهر عموداً مستقلّاً — والعهدةُ الكلّية المُمرَّرة = physical + shortfall", () => {
    // جهةٌ: قبضت 2500، حُمِّل عليها 500 عجز، ورّدت 2500 ⇒ عهدةٌ كلّية = 500 (currentBalance)، نقدٌ ماديّ = 0.
    const r = computePartyExposure({
      cashInHand: "500", // العهدةُ الكلّية (نقد + عجز) — ما يُخزَّنه currentBalance
      parcels: [],
      ledger: [{ entryType: "SHORTFALL_ASSIGNED", amount: "500" }],
    });
    expect(r.cashInHand).toBe("0.00"); // نقدٌ ماديٌّ وحده — لا يُعرَض الدَينُ نقداً
    expect(r.shortfallOwed).toBe("500.00");
    // net لا يتغيّر: الجهةُ ما زالت مدينةً بالعجز (physical 0 + shortfall 500).
    expect(r.netResponsibility).toBe("500.00");
  });

  it("صافي المسؤوليّة لا يتغيّر بفصل العجز — نقدٌ ماديّ + عجز + طرود − أجور", () => {
    const r = computePartyExposure({
      cashInHand: "3000", // عهدةٌ كلّية = 2500 نقد ماديّ + 500 عجز
      parcels: [mkParcel({ parcelStatus: "ASSIGNED", codAmount: "10000" })],
      ledger: [
        { entryType: "SHORTFALL_ASSIGNED", amount: "500" },
        { entryType: "FEE_EARNED", amount: "1000" },
      ],
    });
    expect(r.cashInHand).toBe("2500.00");
    expect(r.shortfallOwed).toBe("500.00");
    expect(r.parcelsInTransit).toBe("10000.00");
    expect(r.feesOwedToThem).toBe("1000.00");
    // 2500 + 10000 + 0 + 500 − 1000 = 12000 (نفس ما كان قبل الفصل: 3000 + 10000 − 1000).
    expect(r.netResponsibility).toBe("12000.00");
  });

  it("بلا عجزٍ في الدفتر: العمود صفر و«نقد بيده» = العهدة المُمرَّرة حرفياً (لا انحدار)", () => {
    const r = computePartyExposure({ cashInHand: "7777.50", parcels: [], ledger: [] });
    expect(r.cashInHand).toBe("7777.50");
    expect(r.shortfallOwed).toBe("0.00");
  });
});

// ─── Codex #1012 P2 — طرود ACCEPTED/PICKED_UP ضمن «بالطريق» (يطابق دلوَ اللوحة) ────────────────
describe("computePartyExposure — العمود ٢ يشمل ACCEPTED/PICKED_UP (طابق board.ts)", () => {
  it("طردٌ قَبِله المندوب (ACCEPTED) أو استلمه (PICKED_UP) يدخل «طرود بالطريق» وnet", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "ACCEPTED", codAmount: "12000" }),
        mkParcel({ parcelStatus: "PICKED_UP", codAmount: "8000" }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("20000.00");
    expect(r.netResponsibility).toBe("20000.00");
  });

  it("الأربعُ الحالاتُ الحيّة معاً (ASSIGNED/ACCEPTED/PICKED_UP/OUT_FOR_DELIVERY) تُجمَع", () => {
    const r = computePartyExposure({
      cashInHand: 0,
      parcels: [
        mkParcel({ parcelStatus: "ASSIGNED", codAmount: "1000" }),
        mkParcel({ parcelStatus: "ACCEPTED", codAmount: "2000" }),
        mkParcel({ parcelStatus: "PICKED_UP", codAmount: "3000" }),
        mkParcel({ parcelStatus: "OUT_FOR_DELIVERY", codAmount: "4000" }),
      ],
      ledger: [],
    });
    expect(r.parcelsInTransit).toBe("10000.00");
  });
});

describe("قواميس التسميات + الألوان", () => {
  it("تسميات الأعمدة موجودة ومجمَّدة", () => {
    expect(Object.isFrozen(PARTY_EXPOSURE_LABEL_AR)).toBe(true);
    // Slice DFP2 (٣١/٨/٢٦): بلا تشكيل — الخطّ يرسم «مُ + كلمة» + تشكيل خطأً في الحجم الصغير.
    expect(PARTY_EXPOSURE_LABEL_AR.cashInHand).toBe("نقد بيده");
    expect(PARTY_EXPOSURE_LABEL_AR.parcelsInTransit).toBe("طرود بالطريق");
    expect(PARTY_EXPOSURE_LABEL_AR.deliveredUncollected).toBe("سلم لم يحصل");
    expect(PARTY_EXPOSURE_LABEL_AR.feesOwedToThem).toBe("أجور له");
    expect(PARTY_EXPOSURE_LABEL_AR.shortfallOwed).toBe("عجز عليه");
    expect(PARTY_EXPOSURE_LABEL_AR.netResponsibility).toBe("صافي المسؤولية");
  });

  it("توكينات ألوان الأعمدة موجودة ومجمَّدة", () => {
    expect(Object.isFrozen(PARTY_EXPOSURE_COLOR_TOKEN)).toBe(true);
    expect(PARTY_EXPOSURE_COLOR_TOKEN.deliveredUncollected).toBe("danger");
    expect(PARTY_EXPOSURE_COLOR_TOKEN.parcelsInTransit).toBe("warning");
    expect(PARTY_EXPOSURE_COLOR_TOKEN.shortfallOwed).toBe("danger");
    expect(PARTY_EXPOSURE_COLOR_TOKEN.netResponsibility).toBe("primary");
  });
});
