import { describe, expect, it } from "vitest";
import {
  computeMonthlySadaqahRunTotals,
  evaluateInvoiceSadaqah,
  type InvoiceSadaqahFact,
  type SadaqahRuleConfig,
} from "../sadaqahRuleEngine";

const BASE_FACT: InvoiceSadaqahFact = {
  invoiceId: 101,
  branchId: 1,
  invoiceStatus: "PAID",
  sourceType: "POS",
  workOrderDelivered: true,
  hasUnsettledDelivery: false,
  isReturnedDelivery: false,
  netSaleAmount: "1000.00",
  realizedProfit: "250.00",
};

describe("محرك قواعد استقطاع الصدقة وحماية الربح (sadaqahRuleEngine)", () => {
  it("مثال المالك ١ (مبلغ ثابت): فاتورة 1000 وربح 250 وصدقة ثابتة 250 => يخرج 0.00 حماية للربح", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "FIXED_AMOUNT",
      minInvoiceAmount: "500.00",
      ratePercent: "0",
      fixedAmount: "250.00",
      branchScopeId: null,
    };

    const res = evaluateInvoiceSadaqah(BASE_FACT, rule);
    expect(res.eligible).toBe(false);
    expect(res.status).toBe("PROTECTED_ZERO");
    expect(res.allocatedAmount).toBe("0.00");
    expect(res.companyRetainedProfit).toBe("250.00");
    expect(res.companyShareOfProfitPct).toBe("100.00");
  });

  it("مبلغ ثابت أقل من الربح الفعلي (مثلاً صدقة 100 وربح 250) => يخرج 100 ويتبقى 150 للشركة", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "FIXED_AMOUNT",
      minInvoiceAmount: "500.00",
      ratePercent: "0",
      fixedAmount: "100.00",
      branchScopeId: null,
    };

    const res = evaluateInvoiceSadaqah(BASE_FACT, rule);
    expect(res.eligible).toBe(true);
    expect(res.status).toBe("ELIGIBLE_ACCRUED");
    expect(res.allocatedAmount).toBe("100.00");
    expect(res.companyRetainedProfit).toBe("150.00");
    expect(res.sadaqahShareOfProfitPct).toBe("40.00");
    expect(res.companyShareOfProfitPct).toBe("60.00");
  });

  it("مثال المالك ٢ (نسبة من الربح): فاتورة 1000 وربح 250 ونسبة 5% => تخرج 12.50 من الربح ويتبقى 95% (237.50) لنا", () => {
    const rule5: SadaqahRuleConfig = {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "500.00",
      ratePercent: "5",
      fixedAmount: "0",
      branchScopeId: null,
    };

    const res5 = evaluateInvoiceSadaqah(BASE_FACT, rule5);
    expect(res5.eligible).toBe(true);
    expect(res5.status).toBe("ELIGIBLE_ACCRUED");
    expect(res5.allocatedAmount).toBe("12.50");
    expect(res5.companyRetainedProfit).toBe("237.50");
    expect(res5.sadaqahShareOfProfitPct).toBe("5.00");
    expect(res5.companyShareOfProfitPct).toBe("95.00");

    const rule10: SadaqahRuleConfig = { ...rule5, ratePercent: "10" };
    const res10 = evaluateInvoiceSadaqah(BASE_FACT, rule10);
    expect(res10.allocatedAmount).toBe("25.00");
    expect(res10.companyRetainedProfit).toBe("225.00");
    expect(res10.sadaqahShareOfProfitPct).toBe("10.00");
    expect(res10.companyShareOfProfitPct).toBe("90.00");
  });

  it("فاتورة بلا ربح أو خاسرة (ربح <= 0) لا يخرج منها شيء في كل الأنماط", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "100.00",
      ratePercent: "5",
      fixedAmount: "0",
      branchScopeId: null,
    };
    expect(evaluateInvoiceSadaqah({ ...BASE_FACT, realizedProfit: "0.00" }, rule)).toMatchObject({
      eligible: false,
      status: "PROTECTED_ZERO",
      allocatedAmount: "0.00",
    });
    expect(evaluateInvoiceSadaqah({ ...BASE_FACT, realizedProfit: "-50.00" }, rule)).toMatchObject({
      eligible: false,
      status: "PROTECTED_ZERO",
      allocatedAmount: "0.00",
    });
  });

  it("شرط فوق مبلغ محدد: الفاتورة المساوية للعتبة أو الأقل منها لا تستقطع، والأكبر تستقطع", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "50000.00",
      ratePercent: "5",
      fixedAmount: "0",
      branchScopeId: null,
    };
    expect(
      evaluateInvoiceSadaqah({ ...BASE_FACT, netSaleAmount: "50000.00", realizedProfit: "10000.00" }, rule).status,
    ).toBe("BELOW_THRESHOLD");
    expect(
      evaluateInvoiceSadaqah({ ...BASE_FACT, netSaleAmount: "50250.00", realizedProfit: "10000.00" }, rule),
    ).toMatchObject({
      eligible: true,
      status: "ELIGIBLE_ACCRUED",
      allocatedAmount: "500.00",
    });
  });

  it("شرط الفواتير التامة البيع فقط: يستبعد الآجل الجزئي وطلب التوصيل بالطريق وأمر الشغل غير المسلم", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "500.00",
      ratePercent: "5",
      fixedAmount: "0",
      branchScopeId: null,
    };

    // آجلة أو مسددة جزئياً => لا تحتسب حتى تصبح PAID
    expect(evaluateInvoiceSadaqah({ ...BASE_FACT, invoiceStatus: "PENDING" }, rule).status).toBe("NOT_COMPLETED");
    expect(evaluateInvoiceSadaqah({ ...BASE_FACT, invoiceStatus: "PARTIALLY_PAID" }, rule).status).toBe("NOT_COMPLETED");

    // طرد في الطريق مع المندوب => لا يحتسب حتى يستقر التسليم والتوريد
    expect(evaluateInvoiceSadaqah({ ...BASE_FACT, hasUnsettledDelivery: true }, rule).status).toBe("NOT_COMPLETED");

    // أمر شغل لم يُسلّم بعد => لا يحتسب
    expect(
      evaluateInvoiceSadaqah({ ...BASE_FACT, sourceType: "WORKORDER", workOrderDelivered: false }, rule).status,
    ).toBe("NOT_COMPLETED");
  });

  it("سقوط وعودة الصدقة عند عودة الفاتورة أو الطلب (RETURNED / CANCELLED / SUPERSEDED / مرتجع توصيل)", () => {
    const rule: SadaqahRuleConfig = {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "500.00",
      ratePercent: "5",
      fixedAmount: "0",
      branchScopeId: null,
    };

    for (const deadStatus of ["RETURNED", "CANCELLED", "SUPERSEDED"] as const) {
      const res = evaluateInvoiceSadaqah({ ...BASE_FACT, invoiceStatus: deadStatus }, rule);
      expect(res.allocatedAmount).toBe("0.00");
      expect(res.status).toBe("RETURNED_DROPPED");
    }

    const returnedParcel = evaluateInvoiceSadaqah({ ...BASE_FACT, isReturnedDelivery: true }, rule);
    expect(returnedParcel.allocatedAmount).toBe("0.00");
    expect(returnedParcel.status).toBe("RETURNED_DROPPED");
  });

  it("مقاصة الترحيل السالب (Carryover) في مسير الصدقة الشهري لا تنتج مبلغ صرف سالب أبداً", () => {
    // حالة ١: إجمالي الشهر 100,000 ومرتجع مرحل 15,000 => الصافي 85,000 والمتبقي للترحيل 0
    expect(computeMonthlySadaqahRunTotals({ grossAllocated: "100000.00", pendingCarryover: "15000.00" })).toEqual({
      grossAllocated: "100000.00",
      carryoverDeducted: "15000.00",
      netPayable: "85000.00",
      remainingCarryoverOut: "0.00",
    });

    // حالة ٢: مرتجعات مرحّلة أكبر من صدقات الشهر الجديد => الصافي 0 والباقي يُرحّل للشهر القادم
    expect(computeMonthlySadaqahRunTotals({ grossAllocated: "10000.00", pendingCarryover: "25000.00" })).toEqual({
      grossAllocated: "10000.00",
      carryoverDeducted: "10000.00",
      netPayable: "0.00",
      remainingCarryoverOut: "15000.00",
    });
  });
});
