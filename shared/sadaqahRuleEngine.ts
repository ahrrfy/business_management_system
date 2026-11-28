/**
 * sadaqahRuleEngine — المحرك الحسابي النقي لقواعد استقطاع الصدقة الجارية من الفواتير.
 *
 * يطبّق سياسة المالك الحاكمة بدقة `Decimal` (صفر `Number`/`parseFloat` على المال):
 *  1. الفواتير التامة البيع فقط (`PAID` + مسلّمة فعلياً بلا إلغاء أو رد).
 *  2. شرط العتبة: صافي مبيعات الفاتورة (دون أمانات التوصيل) أكبر من `minInvoiceAmount`.
 *  3. حماية الربح مفعّلة افتراضياً وبلا استثناء:
 *     - ربح الفاتورة <= 0  ==> يخرج 0.00 د.ع.
 *     - نمط المبلغ الثابت (`FIXED_AMOUNT`): إذا كان `fixedAmount >= realizedProfit` ==> يخرج 0.00 د.ع
 *       (لا تقليم جزئي ولا أكل لكامل الربح؛ مثال: فاتورة 1000 وربح 250 وثابت 250 ==> 0.00).
 *     - نمط النسبة المئوية (`PROFIT_PERCENTAGE`): النسبة تُقتطع من `realizedProfit` نفسه
 *       (مثال: ربح 250 ونسبة 5% ==> 12.50 للصدقة و237.50 أي 95% للشركة).
 */
import Decimal from "decimal.js";
import type { SadaqahAllocationStatus, SadaqahDeductionMode } from "./zakatSadaqahTerms";

const D = (v: string | number | Decimal | null | undefined): Decimal => {
  if (v === null || v === undefined || v === "") return new Decimal(0);
  const parsed = new Decimal(v);
  if (!parsed.isFinite()) throw new Error(`قيمة عشرية غير صالحة في محرك الصدقة: ${String(v)}`);
  return parsed;
};

const round2 = (v: Decimal): Decimal => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const fmt2 = (v: Decimal): string => round2(v).toFixed(2);

const RETURNED_OR_VOIDED_INVOICE_STATUSES = new Set([
  "CANCELLED",
  "RETURNED",
  "SUPERSEDED",
]);

export interface SadaqahRuleConfig {
  isActive: boolean;
  mode: SadaqahDeductionMode;
  /** الحد الأدنى لصافي قيمة الفاتورة (تتأهل الفاتورة متى كان صافيها أكبر من هذا المبلغ). */
  minInvoiceAmount: string;
  /** النسبة المئوية من صافي ربح الفاتورة (بين 0 و 100 حصراً عند اختيار PROFIT_PERCENTAGE). */
  ratePercent: string;
  /** المبلغ المقطوع بالدينار العراقي عند اختيار FIXED_AMOUNT. */
  fixedAmount: string;
  /** null = تشمل جميع الفروع، أو رقم فرع محدد. */
  branchScopeId?: number | null;
}

export interface InvoiceSadaqahFact {
  invoiceId: number;
  branchId: number;
  invoiceStatus: string;
  sourceType: "POS" | "ONLINE" | "ORDER" | "WORKORDER";
  /** لأوامر الشغل: هل تم تسليم الأمر للعميل فعلياً؟ */
  workOrderDelivered?: boolean;
  /** لطلبات التوصيل: هل لا تزال الشحنة في الطريق أو غير مسواة؟ */
  hasUnsettledDelivery?: boolean;
  /** هل عادت الشحنة أو رُفض استلامها؟ */
  isReturnedDelivery?: boolean;
  /** صافي مبيعات الفاتورة بعد الخصم والمرتجعات ودون أجور التوصيل العابرة. */
  netSaleAmount: string;
  /** صافي الربح المحقق الفعلي للفاتورة بعد كلفة المبيعات وحصة الأمانة والهدايا والمرتجع. */
  realizedProfit: string;
}

export interface SadaqahEvaluationResult {
  eligible: boolean;
  status: SadaqahAllocationStatus;
  allocatedAmount: string;
  companyRetainedProfit: string;
  sadaqahShareOfProfitPct: string;
  companyShareOfProfitPct: string;
  reasonAr: string;
}

function buildZeroResult(
  realizedProfit: Decimal,
  status: Exclude<SadaqahAllocationStatus, "ELIGIBLE_ACCRUED">,
  reasonAr: string,
): SadaqahEvaluationResult {
  return {
    eligible: false,
    status,
    allocatedAmount: "0.00",
    companyRetainedProfit: fmt2(realizedProfit),
    sadaqahShareOfProfitPct: "0.00",
    companyShareOfProfitPct: realizedProfit.gt(0) ? "100.00" : "0.00",
    reasonAr,
  };
}

export function evaluateInvoiceSadaqah(
  fact: InvoiceSadaqahFact,
  rule: SadaqahRuleConfig | null | undefined,
): SadaqahEvaluationResult {
  const netSale = round2(D(fact.netSaleAmount));
  const profit = round2(D(fact.realizedProfit));

  // 1. فحص الفواتير والطلبات الملغاة أو العائدة أولاً (تسقط وتعود بعودة الفاتورة أو الطلب).
  if (
    RETURNED_OR_VOIDED_INVOICE_STATUSES.has(fact.invoiceStatus) ||
    fact.isReturnedDelivery === true ||
    netSale.lte(0)
  ) {
    return buildZeroResult(
      profit,
      "RETURNED_DROPPED",
      "سقط استقطاع الصدقة لأن الفاتورة أو الطلب ملغى أو مرتجع.",
    );
  }

  // 2. فحص تفعيل القاعدة ونطاق الفرع.
  if (!rule || !rule.isActive) {
    return buildZeroResult(
      profit,
      "INACTIVE_RULE",
      "قاعدة استقطاع الصدقة غير مفعلة حالياً.",
    );
  }
  if (rule.branchScopeId != null && Number(rule.branchScopeId) !== Number(fact.branchId)) {
    return buildZeroResult(
      profit,
      "INACTIVE_RULE",
      "الفاتورة خارج نطاق الفرع المحدد في قاعدة الصدقة.",
    );
  }

  // 3. بوابة «الفواتير التامة البيع فقط»: مسددة بالكامل + مسلمة فعلياً بلا شحنة معلقة بالطريق.
  const woCompleted =
    fact.sourceType !== "WORKORDER" || fact.workOrderDelivered !== false;
  const deliveryCompleted = fact.hasUnsettledDelivery !== true;
  const fullyPaid = fact.invoiceStatus === "PAID";
  if (!fullyPaid || !woCompleted || !deliveryCompleted) {
    return buildZeroResult(
      profit,
      "NOT_COMPLETED",
      !fullyPaid
        ? "الفاتورة غير مسددة بالكامل بعد؛ تحتسب الصدقة للفواتير التامة البيع فقط."
        : "الطلب لم يكتمل تسليمه وتوريده بعد؛ تحتسب الصدقة بعد تمام البيع والتسليم.",
    );
  }

  // 4. فحص عتبة قيمة الفاتورة («فوق مبلغ محدد»).
  const minThreshold = round2(D(rule.minInvoiceAmount));
  if (!netSale.gt(minThreshold)) {
    return buildZeroResult(
      profit,
      "BELOW_THRESHOLD",
      `صافي الفاتورة (${fmt2(netSale)}) لم يتجاوز حد الاستقطاع المحدد (${fmt2(minThreshold)}).`,
    );
  }

  // 5. صمام حماية الربح التلقائي (مفعل افتراضياً وبلا استثناء).
  if (profit.lte(0)) {
    return buildZeroResult(
      profit,
      "PROTECTED_ZERO",
      "تمت حماية الفاتورة: لا يوجد ربح صافٍ موجب ليخرج منه استقطاع الصدقة.",
    );
  }

  if (rule.mode === "FIXED_AMOUNT") {
    const fixed = round2(D(rule.fixedAmount));
    if (fixed.lte(0)) {
      return buildZeroResult(
        profit,
        "INACTIVE_RULE",
        "مبلغ الصدقة الثابت في القاعدة يساوي صفراً.",
      );
    }
    // قاعدة المالك الحرفية: إذا كان مبلغ الصدقة المحدد >= مبلغ الربح فلا يخرج من الفاتورة شيء.
    if (fixed.gte(profit)) {
      return buildZeroResult(
        profit,
        "PROTECTED_ZERO",
        `تمت حماية الربح: مبلغ الصدقة الثابت (${fmt2(fixed)}) يساوي أو يتجاوز ربح الفاتورة (${fmt2(profit)}) فلم يُقتطع شيء.`,
      );
    }
    const retained = round2(profit.minus(fixed));
    const sadaqahPct = round2(fixed.div(profit).times(100));
    const companyPct = round2(new Decimal(100).minus(sadaqahPct));
    return {
      eligible: true,
      status: "ELIGIBLE_ACCRUED",
      allocatedAmount: fmt2(fixed),
      companyRetainedProfit: fmt2(retained),
      sadaqahShareOfProfitPct: fmt2(sadaqahPct),
      companyShareOfProfitPct: fmt2(companyPct),
      reasonAr: `استُقطع مبلغ ثابت (${fmt2(fixed)}) وبقي للشركة (${fmt2(retained)}) من ربح الفاتورة.`,
    };
  }

  // نمط النسبة المئوية من صافي الربح (PROFIT_PERCENTAGE)
  const rate = D(rule.ratePercent);
  if (rate.lte(0)) {
    return buildZeroResult(
      profit,
      "INACTIVE_RULE",
      "نسبة الصدقة المحددة تساوي صفراً.",
    );
  }
  if (rate.gte(100)) {
    return buildZeroResult(
      profit,
      "PROTECTED_ZERO",
      "تمت حماية الربح: لا يجوز أن تستهلك نسبة الصدقة كامل ربح الفاتورة (100%).",
    );
  }

  const allocated = round2(profit.times(rate).div(100));
  if (allocated.lte(0) || allocated.gte(profit)) {
    return buildZeroResult(
      profit,
      "PROTECTED_ZERO",
      "تمت حماية الربح لصغر الهامش المحقق على الفاتورة.",
    );
  }
  const retained = round2(profit.minus(allocated));
  const sadaqahPct = round2(rate);
  const companyPct = round2(new Decimal(100).minus(sadaqahPct));

  return {
    eligible: true,
    status: "ELIGIBLE_ACCRUED",
    allocatedAmount: fmt2(allocated),
    companyRetainedProfit: fmt2(retained),
    sadaqahShareOfProfitPct: fmt2(sadaqahPct),
    companyShareOfProfitPct: fmt2(companyPct),
    reasonAr: `استُقطعت نسبة ${fmt2(sadaqahPct)}% من ربح الفاتورة (${fmt2(allocated)}) وبقي للشركة ${fmt2(companyPct)}% (${fmt2(retained)}).`,
  };
}

export interface MonthlySadaqahRunTotalsInput {
  grossAllocated: string;
  pendingCarryover: string;
}

export interface MonthlySadaqahRunTotalsResult {
  grossAllocated: string;
  carryoverDeducted: string;
  netPayable: string;
  remainingCarryoverOut: string;
}

/**
 * يحسب صافي مسير الصدقة الشهري بعد خصم أي أرصدة مستردة مرحّلة (Carryover)
 * ناتجة عن فواتير عادت في هذا الشهر بعد أن صُرفت صدقتها في شهر سابق.
 */
export function computeMonthlySadaqahRunTotals(
  input: MonthlySadaqahRunTotalsInput,
): MonthlySadaqahRunTotalsResult {
  const gross = Decimal.max(0, round2(D(input.grossAllocated)));
  const carry = Decimal.max(0, round2(D(input.pendingCarryover)));

  if (carry.lte(gross)) {
    return {
      grossAllocated: fmt2(gross),
      carryoverDeducted: fmt2(carry),
      netPayable: fmt2(gross.minus(carry)),
      remainingCarryoverOut: "0.00",
    };
  }

  return {
    grossAllocated: fmt2(gross),
    carryoverDeducted: fmt2(gross),
    netPayable: "0.00",
    remainingCarryoverOut: fmt2(carry.minus(gross)),
  };
}
