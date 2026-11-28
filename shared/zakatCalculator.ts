/**
 * zakatCalculator — المحرك النقي لاحتساب فريضة الزكاة السنوية على رأس المال وصافي الموجودات الزكوية.
 *
 * مبني وفق المعيار الشرعي رقم (35) لهيئة المحاسبة والمراجعة للمؤسسات المالية الإسلامية (AAOIFI)
 * وسياسة المالك المعتمدة:
 *  - النصاب الشرعي: 85 غراماً من الذهب الخالص عيار 24 مقوماً بالدينار العراقي يوم الحول.
 *  - نسبة الزكاة: 2.5% للحول القمري الهجري (354 يوماً)، أو 2.5775% للسنة المالية الميلادية.
 *  - المخزون المملوك (عروض التجارة): يُقوّم افتراضياً بسعر البيع السائد وقت الحول، مع إتاحة
 *    التبديل الفوري إلى متوسط التكلفة المرجح (WAVG) أو إدخال تسوية موثقة قبل الاعتماد.
 *  - تُستبعد آلياً: الموجودات الثابتة التشغيلية (عروض القنية)، وبضاعة الأمانة غير المباعة،
 *    ولا يُخصم مخصص نهاية الخدمة طويل الأجل غير الحال.
 *  - التوجيه المحاسبي التلقائي: تُخصم الفريضة من حقوق الملكية (الأرباح المحتجزة افتراضياً أو جاري المالك).
 */
import Decimal from "decimal.js";
import type {
  ZakatCalendarType,
  ZakatEquitySourceRole,
  ZakatInventoryValuationMode,
} from "./zakatSadaqahTerms";

export const ZAKAT_GOLD_NISAB_GRAMS = "85";
export const ZAKAT_HIJRI_RATE_PCT = "2.5";
export const ZAKAT_GREGORIAN_RATE_PCT = "2.5775";

const D = (v: string | number | Decimal | null | undefined): Decimal => {
  if (v === null || v === undefined || v === "") return new Decimal(0);
  const parsed = new Decimal(v);
  if (!parsed.isFinite()) throw new Error(`قيمة غير صالحة في حاسبة الزكاة: ${String(v)}`);
  return parsed;
};

const round2 = (v: Decimal): Decimal => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const fmt2 = (v: Decimal): string => round2(v).toFixed(2);
const nonNeg = (v: Decimal): Decimal => Decimal.max(0, round2(v));

export interface ZakatSystemSnapshot {
  asOfDate: string;
  // (+) الموجودات الزكوية
  cashAndDrawers: string;
  treasuryAndTransit: string;
  bankAndCards: string;
  electronicWallets: string;
  telecomAndDigitalWallets: string;
  exchangeDebitBalances: string;
  collectibleCustomerAr: string;
  courierCodFloat: string;
  supplierAndEmployeeAdvances: string;
  goodLoansReceivable: string;
  ownedInventoryAtSellingPrice: string;
  ownedInventoryAtWavgCost: string;
  workInProgressAtCost: string;

  // (-) الالتزامات والحسميات الحالة واجبة الأداء
  supplierApAndGrni: string;
  consignmentPayable: string;
  customerAdvancesAndDeferred: string;
  deliveryFeesHeldAndDue: string;
  accruedSalariesAndPayrollTaxes: string;
  accruedUnpaidExpenses: string;
  unpaidSadaqahPool: string;
  exchangeAndShortTermPayables: string;

  // (0) بنود معفاة شرعاً أو مستبعدة (للإفصاح والشفافية في الشهادة)
  exemptFixedAssetsNbv: string;
  exemptUnsoldConsignmentValue: string;
  excludedLongTermEosProvision: string;
  negativeStockItemsCount: number;
}

export interface ZakatCalculationOptions {
  calendarType: ZakatCalendarType;
  goldPrice24kIqd: string;
  inventoryValuationMode?: ZakatInventoryValuationMode;
  manualInventoryAdjustmentIqd?: string;
  doubtfulReceivablesDeductionIqd?: string;
  equitySourceRole?: ZakatEquitySourceRole;
}

export interface ZakatWorksheetLine {
  key: string;
  label: string;
  iraqiAccountCode: string;
  amount: string;
  note: string;
}

export interface ZakatCalculationResult {
  asOfDate: string;
  calendarType: ZakatCalendarType;
  inventoryValuationMode: ZakatInventoryValuationMode;
  equitySourceRole: ZakatEquitySourceRole;
  nisabGoldGrams: string;
  goldPrice24kIqd: string;
  nisabAmountIqd: string;
  selectedInventoryValue: string;
  alternativeInventoryValue: string;
  manualInventoryAdjustmentIqd: string;
  doubtfulReceivablesDeductionIqd: string;
  assetLines: ZakatWorksheetLine[];
  liabilityLines: ZakatWorksheetLine[];
  exemptLines: ZakatWorksheetLine[];
  totalZakatableAssets: string;
  totalDeductibleLiabilities: string;
  rawNetWorthSigned: string;
  netZakatableBase: string;
  isAboveNisab: boolean;
  appliedRatePercent: string;
  zakatDueAmount: string;
}

export function computeZakatAssessment(
  snapshot: ZakatSystemSnapshot,
  options: ZakatCalculationOptions,
): ZakatCalculationResult {
  const valuationMode: ZakatInventoryValuationMode =
    options.inventoryValuationMode ?? "SELLING_PRICE";
  const equitySourceRole: ZakatEquitySourceRole =
    options.equitySourceRole ?? "RETAINED_EARNINGS";

  const goldPrice = nonNeg(D(options.goldPrice24kIqd));
  const nisabAmount = round2(goldPrice.times(ZAKAT_GOLD_NISAB_GRAMS));

  const invSelling = nonNeg(D(snapshot.ownedInventoryAtSellingPrice));
  const invCost = nonNeg(D(snapshot.ownedInventoryAtWavgCost));
  const invAdj = round2(D(options.manualInventoryAdjustmentIqd ?? "0"));
  const baseInventory = valuationMode === "SELLING_PRICE" ? invSelling : invCost;
  const altInventory = valuationMode === "SELLING_PRICE" ? invCost : invSelling;
  const effectiveInventory = nonNeg(baseInventory.plus(invAdj));

  const grossAr = nonNeg(D(snapshot.collectibleCustomerAr));
  const doubtfulDeduction = Decimal.min(
    grossAr,
    nonNeg(D(options.doubtfulReceivablesDeductionIqd ?? "0")),
  );
  const netCollectibleAr = nonNeg(grossAr.minus(doubtfulDeduction));

  const assetLines: ZakatWorksheetLine[] = [
    {
      key: "CASH_DRAWERS",
      label: "النقدية في الصناديق وأدراج الكاشير",
      iraqiAccountCode: "181",
      amount: fmt2(nonNeg(D(snapshot.cashAndDrawers))),
      note: "نقد محقق فعلياً في صناديق الفروع.",
    },
    {
      key: "TREASURY_TRANSIT",
      label: "النقدية في الخزينة المركزية والنقد بالطريق",
      iraqiAccountCode: "182 / 187 / 188",
      amount: fmt2(nonNeg(D(snapshot.treasuryAndTransit))),
      note: "يشمل الخزينة المركزية والنقد الأجنبي المقوم والنقد قيد التحويل.",
    },
    {
      key: "BANK_CARDS",
      label: "أرصدة المصارف وحسابات البطاقات",
      iraqiAccountCode: "183",
      amount: fmt2(nonNeg(D(snapshot.bankAndCards))),
      note: "الأرصدة النقدية الجاهزة لدى المصارف وأجهزة الدفع.",
    },
    {
      key: "WALLETS_DIGITAL",
      label: "المحافظ الإلكترونية ومحافظ المزودين والاتصالات",
      iraqiAccountCode: "184 / 1845",
      amount: fmt2(
        nonNeg(D(snapshot.electronicWallets)).plus(
          nonNeg(D(snapshot.telecomAndDigitalWallets)),
        ),
      ),
      note: "أرصدة المحافظ الرقمية ورصيد الاتصالات ومزودي الكروت.",
    },
    {
      key: "EXCHANGE_DEBIT",
      label: "أرصدتنا المدينة لدى شركات الصيرفة",
      iraqiAccountCode: "185 / 186 / 1582",
      amount: fmt2(nonNeg(D(snapshot.exchangeDebitBalances))),
      note: "أموال الشركة المودعة أو المستحقة لدى الصرافين.",
    },
    {
      key: "COLLECTIBLE_AR",
      label: "ذمم العملاء التجارية المرجوة التحصيل",
      iraqiAccountCode: "151",
      amount: fmt2(netCollectibleAr),
      note: doubtfulDeduction.gt(0)
        ? `بعد حسم ديون غير مرجوة قدرها ${fmt2(doubtfulDeduction)} د.ع.`
        : "كامل الذمم المدينة الجيدة المرجوة السداد.",
    },
    {
      key: "COURIER_ADVANCES_LOANS",
      label: "عهدة مناديب التوصيل والسلف والقروض الحسنة المرجوة",
      iraqiAccountCode: "1581 / 153 / 1584",
      amount: fmt2(
        nonNeg(D(snapshot.courierCodFloat))
          .plus(nonNeg(D(snapshot.supplierAndEmployeeAdvances)))
          .plus(nonNeg(D(snapshot.goodLoansReceivable))),
      ),
      note: "صافي عهدة التحصيل غير المكررة مع ذمم العملاء والسلف الجيدة.",
    },
    {
      key: "OWNED_INVENTORY",
      label:
        valuationMode === "SELLING_PRICE"
          ? "عروض التجارة المملوكة (مقومة بسعر البيع السائد)"
          : "عروض التجارة المملوكة (مقومة بمتوسط التكلفة المرجح)",
      iraqiAccountCode: "131 / 132",
      amount: fmt2(effectiveInventory),
      note: invAdj.isZero()
        ? "تستثني بضاعة الأمانة والأصناف الخدمية والبكجات المركبة والأرصدة السالبة."
        : `شاملة تسوية تقويم يدوية قدرها ${fmt2(invAdj)} د.ع قبل الاعتماد.`,
    },
    {
      key: "WORK_IN_PROGRESS",
      label: "مواد أوامر الشغل قيد التنفيذ (WIP)",
      iraqiAccountCode: "12",
      amount: fmt2(nonNeg(D(snapshot.workInProgressAtCost))),
      note: "تكلفة المواد المملوكة المصروفة فعلياً على أوامر شغل قيد الإنجاز.",
    },
  ];

  const liabilityLines: ZakatWorksheetLine[] = [
    {
      key: "SUPPLIER_AP_GRNI",
      label: "ذمم الموردين الدائنة وبضاعة مستلمة غير مفوترة",
      iraqiAccountCode: "261 / 2615",
      amount: fmt2(nonNeg(D(snapshot.supplierApAndGrni))),
      note: "الديون التجارية الحالة للموردين.",
    },
    {
      key: "CONSIGNMENT_PAYABLE",
      label: "حقوق مودعي بضائع الأمانة المستحقة",
      iraqiAccountCode: "2632",
      amount: fmt2(nonNeg(D(snapshot.consignmentPayable))),
      note: "أمانة مالية عن بضائع الغير المباعة لا تملكها الشركة.",
    },
    {
      key: "CUSTOMER_ADVANCES",
      label: "عرابين وسلف العملاء وإيرادات الخدمات المؤجلة",
      iraqiAccountCode: "2691",
      amount: fmt2(nonNeg(D(snapshot.customerAdvancesAndDeferred))),
      note: "مبالغ مقبوضة قبل إتمام البيع أو التسليم.",
    },
    {
      key: "DELIVERY_FEES_HELD",
      label: "أمانات ومستحقات أجور التوصيل للمناديب",
      iraqiAccountCode: "2631",
      amount: fmt2(nonNeg(D(snapshot.deliveryFeesHeldAndDue))),
      note: "أجور توصيل محصلة لحساب جهات التوصيل.",
    },
    {
      key: "PAYROLL_AND_TAXES",
      label: "الرواتب والضرائب والضمان والمصروفات المستحقة الحالة",
      iraqiAccountCode: "265 / 266 / 268",
      amount: fmt2(
        nonNeg(D(snapshot.accruedSalariesAndPayrollTaxes)).plus(
          nonNeg(D(snapshot.accruedUnpaidExpenses)),
        ),
      ),
      note: "التزامات تشغيلية حالة واجبة السداد.",
    },
    {
      key: "UNPAID_SADAQAH_POOL",
      label: "رصيد صندوق الصدقات المتجمع غير المصروف",
      iraqiAccountCode: "2685",
      amount: fmt2(nonNeg(D(snapshot.unpaidSadaqahPool))),
      note: "مال خرج التزاماً للفقراء بانتظار الصرف الشهري فيُحسم من الوعاء.",
    },
    {
      key: "EXCHANGE_AND_LOANS_DUE",
      label: "ذمم الصيرفات الدائنة والأقساط والالتزامات الحالة الأخرى",
      iraqiAccountCode: "24 / 2682 / 269",
      amount: fmt2(nonNeg(D(snapshot.exchangeAndShortTermPayables))),
      note: "التزامات مالية حالة واجبة الأداء خلال الحول.",
    },
  ];

  const exemptLines: ZakatWorksheetLine[] = [
    {
      key: "EXEMPT_FIXED_ASSETS",
      label: "الموجودات الثابتة التشغيلية — مكائن الطباعة والأثاث والأجهزة (عروض قنية)",
      iraqiAccountCode: "11",
      amount: fmt2(nonNeg(D(snapshot.exemptFixedAssetsNbv))),
      note: "معفاة شرعاً لأنها مقتناة للاستعمال والإنتاج لا للمتاجرة والبيع.",
    },
    {
      key: "EXEMPT_CONSIGNMENT_STOCK",
      label: "بضاعة الأمانة المعروضة على الرفوف غير المباعة",
      iraqiAccountCode: "خارج 131",
      amount: fmt2(nonNeg(D(snapshot.exemptUnsoldConsignmentValue))),
      note: "مستبعدة لأن ملكيتها التامة لمودعيها وزكاتها واجبة عليهم.",
    },
    {
      key: "EXCLUDED_EOS_PROVISION",
      label: "مخصص مكافأة نهاية الخدمة غير الحال",
      iraqiAccountCode: "267",
      amount: fmt2(nonNeg(D(snapshot.excludedLongTermEosProvision))),
      note: "لا يُحسم من وعاء الزكاة لأنه مخصص احتمالي طويل الأجل غير مستحق الأداء فوراً.",
    },
  ];

  const totalAssets = assetLines.reduce((sum, l) => sum.plus(D(l.amount)), new Decimal(0));
  const totalLiabilities = liabilityLines.reduce((sum, l) => sum.plus(D(l.amount)), new Decimal(0));
  const rawNet = round2(totalAssets.minus(totalLiabilities));
  const netBase = nonNeg(rawNet);

  const isAboveNisab = nisabAmount.gt(0) && netBase.gte(nisabAmount);
  const rateStr =
    options.calendarType === "GREGORIAN"
      ? ZAKAT_GREGORIAN_RATE_PCT
      : ZAKAT_HIJRI_RATE_PCT;
  const rateD = new Decimal(rateStr);
  const zakatDue = isAboveNisab ? round2(netBase.times(rateD).div(100)) : new Decimal(0);

  return {
    asOfDate: snapshot.asOfDate,
    calendarType: options.calendarType,
    inventoryValuationMode: valuationMode,
    equitySourceRole,
    nisabGoldGrams: ZAKAT_GOLD_NISAB_GRAMS,
    goldPrice24kIqd: fmt2(goldPrice),
    nisabAmountIqd: fmt2(nisabAmount),
    selectedInventoryValue: fmt2(effectiveInventory),
    alternativeInventoryValue: fmt2(altInventory),
    manualInventoryAdjustmentIqd: fmt2(invAdj),
    doubtfulReceivablesDeductionIqd: fmt2(doubtfulDeduction),
    assetLines,
    liabilityLines,
    exemptLines,
    totalZakatableAssets: fmt2(totalAssets),
    totalDeductibleLiabilities: fmt2(totalLiabilities),
    rawNetWorthSigned: fmt2(rawNet),
    netZakatableBase: fmt2(netBase),
    isAboveNisab,
    appliedRatePercent: rateD.toFixed(4),
    zakatDueAmount: fmt2(zakatDue),
  };
}
