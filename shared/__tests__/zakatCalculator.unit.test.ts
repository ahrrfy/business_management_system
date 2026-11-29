import { describe, expect, it } from "vitest";
import {
  ZAKAT_GOLD_NISAB_GRAMS,
  ZAKAT_GREGORIAN_RATE_PCT,
  ZAKAT_HIJRI_RATE_PCT,
  computeZakatAssessment,
  type ZakatSystemSnapshot,
} from "../zakatCalculator";

const SAMPLE_SNAPSHOT: ZakatSystemSnapshot = {
  asOfDate: "2026-12-31",
  cashAndDrawers: "5000000.00",
  treasuryAndTransit: "15000000.00",
  bankAndCards: "10000000.00",
  electronicWallets: "2000000.00",
  telecomAndDigitalWallets: "1000000.00",
  exchangeDebitBalances: "3000000.00",
  collectibleCustomerAr: "8000000.00",
  courierCodFloat: "1500000.00",
  supplierAndEmployeeAdvances: "500000.00",
  goodLoansReceivable: "0.00",
  ownedInventoryAtSellingPrice: "40000000.00",
  ownedInventoryAtWavgCost: "30000000.00",
  workInProgressAtCost: "1000000.00",

  supplierApAndGrni: "12000000.00",
  consignmentPayable: "3000000.00",
  customerAdvancesAndDeferred: "1000000.00",
  deliveryFeesHeldAndDue: "200000.00",
  accruedSalariesAndPayrollTaxes: "4000000.00",
  accruedUnpaidExpenses: "500000.00",
  unpaidSadaqahPool: "300000.00",
  exchangeAndShortTermPayables: "1000000.00",

  exemptFixedAssetsNbv: "45000000.00",
  exemptUnsoldConsignmentValue: "18000000.00",
  excludedLongTermEosProvision: "6000000.00",
  negativeStockItemsCount: 0,
};

describe("محرك احتساب فريضة الزكاة السنوية (zakatCalculator - AAOIFI 35)", () => {
  it("يعتمد افتراضياً سعر البيع السائد للمخزون ويستبعد الأصول الثابتة وبضاعة الأمانة ومخصص نهاية الخدمة غير الحال", () => {
    expect(ZAKAT_GOLD_NISAB_GRAMS).toBe("85");
    expect(ZAKAT_HIJRI_RATE_PCT).toBe("2.5");
    expect(ZAKAT_GREGORIAN_RATE_PCT).toBe("2.5775");

    // سعر غرام الذهب 24 = 150,000 د.ع => النصاب = 85 * 150,000 = 12,750,000 د.ع
    // إجمالي الموجودات (بسعر البيع 40م) = 87,000,000 د.ع
    // إجمالي الحسميات الحالة = 22,000,000 د.ع
    // صافي الوعاء الزكوي = 65,000,000 د.ع (> النصاب)
    // الزكاة الهجرية 2.5% = 1,625,000.00 د.ع
    const res = computeZakatAssessment(SAMPLE_SNAPSHOT, {
      calendarType: "HIJRI",
      goldPrice24kIqd: "150000",
    });

    expect(res.inventoryValuationMode).toBe("SELLING_PRICE");
    expect(res.selectedInventoryValue).toBe("40000000.00");
    expect(res.alternativeInventoryValue).toBe("30000000.00");
    expect(res.nisabAmountIqd).toBe("12750000.00");
    expect(res.totalZakatableAssets).toBe("87000000.00");
    expect(res.totalDeductibleLiabilities).toBe("22000000.00");
    expect(res.netZakatableBase).toBe("65000000.00");
    expect(res.isAboveNisab).toBe(true);
    expect(res.zakatDueAmount).toBe("1625000.00");
    expect(res.equitySourceRole).toBe("RETAINED_EARNINGS");
  });

  it("يسمح بتبديل تقييم المخزون إلى متوسط التكلفة WAVG أو إدخال تسوية قبل الاعتماد ويدعم الحول الميلادي 2.5775%", () => {
    // بالتكلفة 30م => الموجودات 77م - الحسميات 22م = 55,000,000 د.ع
    // مع مخصص ديون غير مرجوة 5,000,000 => الوعاء = 50,000,000 د.ع
    // نسبة الميلادي 2.5775% * 50,000,000 = 1,288,750.00 د.ع
    const res = computeZakatAssessment(SAMPLE_SNAPSHOT, {
      calendarType: "GREGORIAN",
      goldPrice24kIqd: "150000",
      inventoryValuationMode: "WAVG_COST",
      doubtfulReceivablesDeductionIqd: "5000000",
      equitySourceRole: "OWNER_CURRENT",
    });

    expect(res.selectedInventoryValue).toBe("30000000.00");
    expect(res.alternativeInventoryValue).toBe("40000000.00");
    expect(res.netZakatableBase).toBe("50000000.00");
    expect(res.appliedRatePercent).toBe("2.5775");
    expect(res.zakatDueAmount).toBe("1288750.00");
    expect(res.equitySourceRole).toBe("OWNER_CURRENT");
  });

  it("إذا كان صافي الوعاء الزكوي دون النصاب (85 غرام ذهب) تكون الزكاة الواجبة 0.00 د.ع", () => {
    const smallSnapshot: ZakatSystemSnapshot = {
      ...SAMPLE_SNAPSHOT,
      ownedInventoryAtSellingPrice: "5000000.00",
      treasuryAndTransit: "0.00",
      bankAndCards: "0.00",
      collectibleCustomerAr: "0.00",
    };
    const res = computeZakatAssessment(smallSnapshot, {
      calendarType: "HIJRI",
      goldPrice24kIqd: "150000",
    });

    expect(res.isAboveNisab).toBe(false);
    expect(res.zakatDueAmount).toBe("0.00");
  });
});
