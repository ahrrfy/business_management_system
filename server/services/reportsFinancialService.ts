// خدمة القوائم المالية (للقراءة فقط) — تُغذّي مركز التقارير.
// المصدر: جدول القيود accountingEntries + جدول المصروفات expenses (لا تخمين).
//
// ⚠️ افتراضات قائمة الأرباح والخسائر المبسّطة (تُعرض في رأس التقرير):
//  • الإيراد/تكلفة المبيعات: قيود SALE + RETURN (RETURN بقيم سالبة ⇒ صافٍ تلقائياً).
//    التكلفة = كلفة الفاتورة وقت البيع (قرار المالك: آخر تكلفة)، الضريبة 0%.
//  • المصروفات التشغيلية: سجلّ المصروفات (ACTIVE) مصنّفةً + الرواتب المستحقّة عبر حدث اعتماد المسيّر
//    (ACCRUAL/ACCRUAL_REVERSAL). **لا** تشمل صرف صافي الراتب أو تحويل الاستقطاعات؛ تلك تسوية التزام
//    وليست مصروف فترة. كما لا تشمل سداد ذمم الموردين (PAYMENT_OUT بـsupplierId)
//    لأنه تسويةُ التزامٍ لا مصروفُ فترة (تكلفته اعتُرف بها وقت البيع) ⇒ لا ازدواج.
import { effectiveDeliveryLedgerEntrySql } from "./delivery/legacyLedger";
import {
  dedupeKeySecondSegmentIdSql,
  settledConsignmentsByDedupeKeySubquerySql,
  settledOnlineCodInvoicesSubquerySql,
} from "./delivery/consignmentCreditKeys";
import { sql } from "drizzle-orm";
import { getDb, type DB, type Tx } from "../db";
import { money, toDbMoney } from "./money";
import { MATERIALIZED_RECEIPT_STATUS_SQL } from "./cash/cashAvailability";
import { notNettedSaleCorrectionReversalRawSql } from "./cash/bookReversalNetting";
import {
  reconcileCustomerBalances,
  reconcileSupplierBalances,
} from "./reconcileService";
import { supplierApEffectSql } from "./ledger/supplierApEffect";
import { readLegacyVoucherActivity } from "./reports/financialActivity";
import { readConsignmentCogs } from "./reports/consignmentCogs";
import { financialActivityJournalSql } from "./reports/financialJournal";
import { readValuationAt } from "./inventory/valuationSnapshot";
import { internalCashMovementSql } from "./reports/financialCashMovement";
import { utcDayRange } from "./businessDay";
import { entryNotHoldReceiptCond } from "./reception/holdReceipts";
import { readCharityLiabilityBalances } from "./zakatSadaqah/posting";

/** أعمدة القيد بالاسم المستعار `ae` — أثر AP الموحَّد (PURCHASE القديم + GRNI/ADJUST الحديث). */
const AE_AP = {
  entryType: sql`ae.entryType`,
  amount: sql`ae.amount`,
  liabilityAccount: sql`ae.purchaseLiabilityAccount`,
  dedupeKey: sql`ae.dedupeKey`,
} as const;

/** فكّ نتيجة mysql2 (الصفوف في الفهرس 0). */
function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

/** نسبة مئوية بقسمة آمنة (صفر المقام ⇒ "0.00"). */
function marginPct(
  numerator: ReturnType<typeof money>,
  denominator: ReturnType<typeof money>,
): string {
  if (denominator.isZero()) return "0.00";
  return numerator.div(denominator).times(100).toDecimalPlaces(2).toString();
}

// تسمياتٌ خاصّة بهذا التقرير (تشرح السياق: «رواتب (مُسجَّلة كمصروف)» ≠ مسير الأجور).
// تسمية الواجهة العامة للدلو في shared/expenseCategories.ts — لا تُوحَّدا: هذه تحمل معنىً إضافياً.
const EXPENSE_CATEGORY_AR: Record<string, string> = {
  RENT: "الإيجار",
  UTILITIES: "الخدمات (ماء/كهرباء)",
  SUPPLIES: "المستلزمات",
  SALARY: "رواتب (مُسجَّلة كمصروف)",
  TRANSPORT: "النقل",
  MAINTENANCE: "الصيانة",
  MARKETING: "التسويق",
  OTHER: "أخرى",
};

const JOURNAL_REVENUE_ROLES = new Set([
  "SALES_STATIONERY",
  "SALES_PRINT",
  "SALES_FLEX",
  "DELIVERY_REVENUE",
  "OTHER_REVENUE",
  "EXCHANGE_COMMISSION",
  "FX_GAIN",
  "ASSET_DISPOSAL_GAIN",
]);
const JOURNAL_EXPENSE_ROLES = new Set([
  "SALARIES",
  "SOCIAL_SECURITY_EXPENSE",
  "EOS_EXPENSE",
  "RENT",
  "UTILITIES",
  "OPERATING_EXPENSE",
  "DELIVERY_EXPENSE",
  "GIFTS_PROMO",
  "DEPRECIATION_EXPENSE",
  "FX_LOSS",
  "ROUNDING_DIFF",
  "ASSET_DISPOSAL_LOSS",
  "PURCHASE_PRICE_VARIANCE",
  "SADAQAH_EXPENSE",
  "LOSSES",
  "OTHER_EXPENSE",
]);
const JOURNAL_ROLE_AR: Record<string, string> = {
  SALARIES: "الأجور والرواتب المستحقّة",
  SOCIAL_SECURITY_EXPENSE: "حصة الشركة في الضمان الاجتماعي",
  EOS_EXPENSE: "مصروف نهاية الخدمة",
  RENT: "الإيجار",
  UTILITIES: "الخدمات (ماء/كهرباء)",
  OPERATING_EXPENSE: "مصروفات تشغيلية",
  DELIVERY_EXPENSE: "مصروفات التوصيل",
  GIFTS_PROMO: "هدايا وترويج",
  DEPRECIATION_EXPENSE: "إهلاك الأصول الثابتة",
  FX_LOSS: "خسائر فروق الصرف",
  ROUNDING_DIFF: "فروق التقريب",
  ASSET_DISPOSAL_LOSS: "خسائر استبعاد الأصول",
  PURCHASE_PRICE_VARIANCE: "فروق أسعار الشراء",
  SADAQAH_EXPENSE: "الصدقات والتكافل المجتمعي",
  LOSSES: "خسائر",
  OTHER_EXPENSE: "مصروفات أخرى",
};

export interface PLLine {
  key: string;
  label: string;
  amount: string;
}

export interface PLCogsBreakdown {
  merchandiseCogs: string;
  workOrderMaterialsCogs: string;
  consignmentCogs: string;
  manualJournalCogs: string;
  workOrderWaste: string;
}

export interface PLSnapshot {
  accountingBasis: "DOUBLE_ENTRY_ACTIVE" | "LEGACY_DERIVED";
  revenue: string;
  cogs: string;
  cogsBreakdown: PLCogsBreakdown;
  grossProfit: string;
  grossMarginPct: string;
  expenseLines: PLLine[]; // مصروفات تشغيلية مصنّفة + سطر الرواتب
  totalExpenses: string;
  netProfit: string;
  netMarginPct: string;
}

async function activeJournalPlSnapshot(
  db: NonNullable<ReturnType<typeof getDb>>,
  cycleId: string,
  from: string,
  to: string,
  branchId?: number,
): Promise<PLSnapshot> {
  const branch = branchId
    ? sql`AND COALESCE(jl.branchId, je.branchId) = ${branchId}`
    : sql``;
  const rows = rowsOf(
    await db.execute(sql`
    SELECT
      jl.role AS role,
      CAST(COALESCE(SUM(jl.debit), 0) AS CHAR) AS debit,
      CAST(COALESCE(SUM(jl.credit), 0) AS CHAR) AS credit
    FROM journalLines jl
    INNER JOIN journalEntries je ON je.id = jl.journalId
    WHERE je.status = 'POSTED'
      ${financialActivityJournalSql()}
      AND je.cycleId = ${cycleId}
      AND je.entryDate >= ${from} AND je.entryDate <= ${to}
      ${branch}
    GROUP BY jl.role
  `),
  ) as Array<{ role: string; debit: string; credit: string }>;

  const breakdownRows = rowsOf(
    await db.execute(sql`
    SELECT
      jl.role AS role,
      je.postingProfile AS postingProfile,
      CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS netDebit
    FROM journalLines jl
    INNER JOIN journalEntries je ON je.id = jl.journalId
    WHERE je.status = 'POSTED'
      ${financialActivityJournalSql()}
      AND je.cycleId = ${cycleId}
      AND jl.role IN ('COGS', 'LOSSES')
      AND je.entryDate >= ${from} AND je.entryDate <= ${to}
      ${branch}
    GROUP BY jl.role, je.postingProfile
  `),
  ) as Array<{ role: string; postingProfile: string | null; netDebit: string }>;

  let revenue = money(0);
  let cogs = money(0);
  let totalExpenses = money(0);
  const expenseLines: PLLine[] = [];
  for (const row of rows) {
    const role = String(row.role);
    const debit = money(row.debit ?? 0);
    const credit = money(row.credit ?? 0);
    if (JOURNAL_REVENUE_ROLES.has(role))
      revenue = revenue.add(credit.sub(debit));
    if (role === "COGS") cogs = cogs.add(debit.sub(credit));
    if (JOURNAL_EXPENSE_ROLES.has(role)) {
      const amount = debit.sub(credit);
      if (!amount.isZero()) {
        expenseLines.push({
          key: role,
          label: JOURNAL_ROLE_AR[role] ?? role,
          amount: toDbMoney(amount),
        });
      }
      totalExpenses = totalExpenses.add(amount);
    }
  }

  let merchandiseCogs = money(0);
  let workOrderMaterialsCogs = money(0);
  let consignmentCogs = money(0);
  let manualJournalCogs = money(0);
  let workOrderWaste = money(0);
  for (const bRow of breakdownRows) {
    const profile = String(bRow.postingProfile ?? "");
    const netDebit = money(bRow.netDebit ?? 0);
    if (bRow.role === "LOSSES") {
      if (profile === "ADJUST_WIP_WASTE") {
        workOrderWaste = workOrderWaste.add(netDebit);
      }
      continue;
    }
    if (profile === "MANUAL_JOURNAL") {
      manualJournalCogs = manualJournalCogs.add(netDebit);
    } else if (
      profile === "PURCHASE_CONSIGNMENT" ||
      profile === "PURCHASE_CONSIGNMENT_SHORTAGE"
    ) {
      consignmentCogs = consignmentCogs.add(netDebit);
    } else if (
      profile === "SALE_SERVICE_FLEX" ||
      profile === "RETURN_SALE_FLEX" ||
      profile === "RETURN_SALE_FLEX_WORKORDER" ||
      profile === "ADJUST_WO_RETRO_COGS"
    ) {
      workOrderMaterialsCogs = workOrderMaterialsCogs.add(netDebit);
    } else {
      merchandiseCogs = merchandiseCogs.add(netDebit);
    }
  }

  const grossProfit = revenue.sub(cogs);
  const netProfit = grossProfit.sub(totalExpenses);
  return {
    accountingBasis: "DOUBLE_ENTRY_ACTIVE",
    revenue: toDbMoney(revenue),
    cogs: toDbMoney(cogs),
    cogsBreakdown: {
      merchandiseCogs: toDbMoney(merchandiseCogs),
      workOrderMaterialsCogs: toDbMoney(workOrderMaterialsCogs),
      consignmentCogs: toDbMoney(consignmentCogs),
      manualJournalCogs: toDbMoney(manualJournalCogs),
      workOrderWaste: toDbMoney(workOrderWaste),
    },
    grossProfit: toDbMoney(grossProfit),
    grossMarginPct: marginPct(grossProfit, revenue),
    expenseLines,
    totalExpenses: toDbMoney(totalExpenses),
    netProfit: toDbMoney(netProfit),
    netMarginPct: marginPct(netProfit, revenue),
  };
}

export interface ProfitLossResult {
  period: { from: string; to: string };
  current: PLSnapshot;
  comparePeriod?: { from: string; to: string };
  previous?: PLSnapshot;
}

// مُصدَّرة (تدقيق ١٧/٧): مصدر الحقيقة الوحيد لصيغة الربح — يستعملها الإقفال السنوي (yearEndService)
// كي لا تنحرف أرقام الإقفال عن قائمة الدخل المعروضة للمالك.
export async function plSnapshot(
  from: string,
  to: string,
  branchId?: number,
): Promise<PLSnapshot> {
  const db = getDb();
  const empty: PLSnapshot = {
    accountingBasis: "LEGACY_DERIVED",
    revenue: "0",
    cogs: "0",
    cogsBreakdown: {
      merchandiseCogs: "0.00",
      workOrderMaterialsCogs: "0.00",
      consignmentCogs: "0.00",
      manualJournalCogs: "0.00",
      workOrderWaste: "0.00",
    },
    grossProfit: "0",
    grossMarginPct: "0.00",
    expenseLines: [],
    totalExpenses: "0",
    netProfit: "0",
    netMarginPct: "0.00",
  };
  if (!db) return empty;

  // بعد تفعيل الدفتر يصبح journalEntries/journalLines المصدر المحاسبي الوحيد. في OFF/SHADOW
  // نبقي التقرير المشتق القديم صراحةً كي لا تختلط قيود الظل مع أرقام التشغيل قبل الاعتماد.
  const modeRow = rowsOf(
    await db.execute(sql`
    SELECT mode, shadowCycleId AS cycleId FROM doubleEntrySettings WHERE id = 1 LIMIT 1
  `),
  )[0] as { mode?: string; cycleId?: string | null } | undefined;
  if (modeRow?.mode === "ACTIVE" && modeRow.cycleId) {
    return activeJournalPlSnapshot(db, modeRow.cycleId, from, to, branchId);
  }

  const branchAe = branchId ? sql`AND ae.branchId = ${branchId}` : sql``;
  const branchEx = branchId ? sql`AND e.branchId = ${branchId}` : sql``;
  const branchJl = branchId
    ? sql`AND COALESCE(jl.branchId, je.branchId) = ${branchId}`
    : sql``;

  const headPlQueries = Promise.all([
    db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE
          WHEN (ae.entryType IN ('SALE','RETURN','DELIVERY_FEE') OR
            (ae.entryType = 'ADJUST' AND
              (ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_ACCRUAL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_RECOGNITION:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CANCEL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_PARTIAL_RETURN:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_STORE_CREDIT:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COURIER_CANCEL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_SHORTFALL_CANCEL:%'
                OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%')))
            AND (ae.entryType <> 'RETURN' OR ae.supplierId IS NULL)
          THEN ae.revenue ELSE 0 END), 0) AS CHAR) AS revenue,
        CAST(COALESCE(SUM(CASE
          WHEN (ae.entryType IN ('SALE','RETURN') OR
            (ae.entryType = 'ADJUST' AND
              (ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_ACCRUAL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_RECOGNITION:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'
                OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%')))
            AND (ae.entryType <> 'RETURN' OR ae.supplierId IS NULL)
          THEN ae.cost ELSE 0 END), 0) AS CHAR) AS cogs,
        CAST(COALESCE(SUM(CASE
          WHEN (ae.entryType IN ('SALE','RETURN') OR
            (ae.entryType = 'ADJUST' AND
              (ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_ACCRUAL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_RECOGNITION:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'
                OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%')))
            AND (ae.entryType <> 'RETURN' OR ae.supplierId IS NULL)
          THEN (CASE WHEN inv_ae.sourceType = 'WORKORDER' OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%' THEN ae.cost ELSE 0 END)
          ELSE 0 END), 0) AS CHAR) AS workOrderMaterialsCogs,
        CAST(COALESCE(SUM(CASE
          WHEN (ae.entryType IN ('SALE','RETURN') OR
            (ae.entryType = 'ADJUST' AND
              (ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_ACCRUAL:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_RECOGNITION:%'
                OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'
                OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%')))
            AND (ae.entryType <> 'RETURN' OR ae.supplierId IS NULL)
          THEN (CASE WHEN inv_ae.sourceType = 'WORKORDER' OR ae.dedupeKey LIKE 'WO-RETRO-COGS:%' THEN 0 ELSE ae.cost END)
          ELSE 0 END), 0) AS CHAR) AS merchandiseCogs,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType IN ('INTERNAL_USE', 'WASTAGE') THEN ae.cost ELSE 0 END), 0) AS CHAR) AS stockLoss,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'WO-WIP-WASTE:%' OR ae.dedupeKey LIKE 'WO-REVERSE-WASTE:%') THEN ae.cost ELSE 0 END), 0) AS CHAR) AS woWaste,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'WO-RETRO-COGS:%:LOSS' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS woRetroLossOffset,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'PURCHRET_LANDED:%' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS purchRetLanded,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'RETURN' AND ae.supplierId IS NOT NULL THEN ae.profit ELSE 0 END), 0) AS CHAR) AS purchRetPriceVar,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'ASSET_DISP_PL:%' OR ae.dedupeKey LIKE 'ASSET_DISP_REV_PL:%') THEN ae.revenue ELSE 0 END), 0) AS CHAR) AS assetDispPl,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'PROD_LABOR:%' OR ae.dedupeKey LIKE 'PROD_LABOR_REV:%') THEN ae.amount ELSE 0 END), 0) AS CHAR) AS prodLaborAbsorption,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'DEPR:%' OR ae.dedupeKey LIKE 'DEPR_ADJ:%') THEN ae.cost ELSE 0 END), 0) AS CHAR) AS depreciation,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType IN ('DELIVERY_FEE', 'DELIVERY_WRITEOFF') THEN ae.cost ELSE 0 END), 0) AS CHAR) AS deliveryCost,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'EXCHANGE_FEE' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS exchangeFee,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'EXCHANGE_FX_DIFF' THEN ae.amount ELSE 0 END), 0) AS CHAR) AS exchangeFxDiff,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'STOCKTAKE:%' THEN ae.profit ELSE 0 END), 0) AS CHAR) AS stocktakeProfit,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'ADJUST:IQD:%' THEN ae.profit ELSE 0 END), 0) AS CHAR) AS iqdRoundingProfit,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'REVAL:%' OR ae.dedupeKey LIKE 'COST_REVAL:%') THEN ae.profit ELSE 0 END), 0) AS CHAR) AS revalProfit,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'GIFT_OUT' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS giftCost,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'DIGITAL_WRITEOFF' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS digitalWriteoff,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'DIGITAL_WALLET_ADJUSTMENT'
            AND ae.notes LIKE 'تعديل رصيد محفظة (IN)%'
          THEN ABS(ae.amount)
          ELSE 0 END), 0) AS CHAR) AS digitalWalletAdjGain,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'DIGITAL_WALLET_ADJUSTMENT'
            AND (ae.notes IS NULL OR ae.notes NOT LIKE 'تعديل رصيد محفظة (IN)%')
          THEN ABS(ae.amount)
          ELSE 0 END), 0) AS CHAR) AS digitalWalletAdjLoss,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'SADAQAH_ACCRUAL:%' OR ae.dedupeKey LIKE 'SADAQAH_REVERSAL:%') THEN ae.cost ELSE 0 END), 0) AS CHAR) AS sadaqahCost,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'AFTERCARE_ISSUE:%' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS aftercareQualityCost,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COST:%' THEN ae.cost ELSE 0 END), 0) AS CHAR) AS fulfillmentExternalCost,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'ADJUST' AND (
            ae.dedupeKey LIKE 'CUSTODY_LOSS:%'
            OR ae.dedupeKey LIKE 'EXPIRED_ADVANCE_RECOVERY:%'
            OR (ae.dedupeKey IS NULL AND (ae.notes LIKE 'تعويض عهدة %' OR ae.notes LIKE 'إثبات ذمة سلفة منتهية الشهر %'))
          ) THEN ABS(ae.amount)
          WHEN ae.entryType = 'ADJUST' AND (
            ae.dedupeKey LIKE 'CUSTODY_LOSS_WAIVER:%'
            OR ae.dedupeKey LIKE 'EXPIRED_ADVANCE_RECOVERY_WAIVER:%'
            OR (ae.dedupeKey IS NULL AND (ae.notes LIKE 'إعفاء تعويض عهدة %' OR ae.notes LIKE 'إلغاء تسوية سلفة منتهية %'))
          ) THEN -ABS(ae.amount)
          ELSE 0 END), 0) AS CHAR) AS custodyRecoveryNetRevenue,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'ADJUST'
            AND (
              ae.dedupeKey LIKE 'PAYROLL_RECEIVABLE_WAIVER:%'
              OR (ae.dedupeKey IS NULL AND ae.notes LIKE 'إلغاء ذمة استرداد راتب مدفوع %')
            )
            AND NOT EXISTS (
              SELECT 1 FROM payrollAccountingEvents pae_w
              WHERE pae_w.accountingEntryId = ae.id
            )
          THEN ABS(ae.amount)
          WHEN ae.entryType = 'ADJUST'
            AND ae.dedupeKey LIKE 'PAYROLL_RECEIVABLE_WAIVER_REV:%'
            AND NOT EXISTS (
              SELECT 1 FROM payrollAccountingEvents pae_w
              WHERE pae_w.accountingEntryId = ae.id
            )
          THEN -ABS(ae.amount)
          ELSE 0 END), 0) AS CHAR) AS payrollReceivableWaiver,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'ADJUST'
            AND (
              ae.dedupeKey LIKE 'TERMINATION:ACCRUAL:%'
              OR ae.dedupeKey LIKE 'TERMINATION:ACCRUAL_REVERSAL:%'
            )
          THEN ae.revenue
          ELSE 0 END), 0) AS CHAR) AS eosOffsetNetRevenue,
        CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'COMMISSION_CLAWBACK:%'
          THEN -ABS(ae.amount)
          WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'COMMISSION_CLAWBACK_WAIVER:%'
          THEN ABS(ae.amount)
          ELSE 0 END), 0) AS CHAR) AS commissionClawbackNetExpense
      FROM accountingEntries ae
      LEFT JOIN invoices inv_ae ON inv_ae.id = ae.invoiceId
      WHERE ae.entryDate >= ${from} AND ae.entryDate <= ${to}
        ${branchAe}
    `),
    db.execute(sql`
      SELECT e.expenseCategory AS category, CAST(COALESCE(SUM(e.amount), 0) AS CHAR) AS amount
      FROM expenses e
      WHERE e.expenseStatus = 'ACTIVE' AND e.expenseSource = 'CASH'
        AND e.expenseDate >= ${from} AND e.expenseDate <= ${to}
        ${branchEx}
      GROUP BY e.expenseCategory
      ORDER BY SUM(e.amount) DESC
    `),
    readLegacyVoucherActivity(db, from, to, branchId),
  ]);
  void headPlQueries.catch(() => {});

  let tailPlQueries!: Promise<
    [
      Awaited<ReturnType<typeof db.execute>>,
      Awaited<ReturnType<typeof readConsignmentCogs>>,
      Awaited<ReturnType<typeof db.execute>>,
      Awaited<ReturnType<typeof db.execute>>,
      Awaited<ReturnType<typeof db.execute>>,
      Awaited<ReturnType<typeof db.execute>>,
    ]
  >;
  const launchTailWithPayroll = <T>(prExec: Promise<T>): Promise<T> => {
    tailPlQueries = Promise.all([
      db.execute(sql`
        SELECT
          jl.role AS role,
          CAST(COALESCE(SUM(jl.debit), 0) AS CHAR) AS debit,
          CAST(COALESCE(SUM(jl.credit), 0) AS CHAR) AS credit
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.postingProfile = 'MANUAL_JOURNAL'
          AND je.entryDate >= ${from} AND je.entryDate <= ${to}
          ${branchJl}
        GROUP BY jl.role
      `),
      readConsignmentCogs(db, from, to, branchId),
      // مصروفات الاستحقاق غير النقدية (شحن وكمرك المشتريات المستحق + صيانة الأصول الثابتة) وعكوس اعترافها
      // وفق تاريخ القيد، على نمط payrollAccountingEvents دون ازدواج عند السداد النقدي اللاحق.
      db.execute(sql`
        SELECT ao.kind AS kind,
          CAST(COALESCE(SUM(ae.amount), 0) AS CHAR) AS amount
        FROM accrualObligationEvents aoe
        INNER JOIN accrualObligations ao ON ao.id = aoe.obligationId
        INNER JOIN accountingEntries ae ON ae.id = aoe.accountingEntryId
        WHERE ao.kind IN ('PURCHASE_SHIPPING', 'ASSET_MAINTENANCE')
          AND aoe.eventType IN ('RECOGNIZED', 'RECOGNITION_REVERSED')
          AND ae.entryType = 'ADJUST'
          AND ae.entryDate >= ${from} AND ae.entryDate <= ${to}
          ${branchAe}
        GROUP BY ao.kind
      `),
      // مصاريف الشراء المحكومة (شحن/كمرك/فحص/تأمين) وعكوسها المرتبطة بحساب المصروف المعتمد.
      db.execute(sql`
        SELECT COALESCE(a.systemRole, 'OTHER_EXPENSE') AS role,
          CAST(COALESCE(SUM(CASE
            WHEN ae.entryType = 'PAYMENT_OUT' THEN ae.amount
            WHEN ae.entryType = 'PAYMENT_IN' THEN -ae.amount
            ELSE ae.amount
          END), 0) AS CHAR) AS amount
        FROM purchaseCharges pc
        INNER JOIN accountingEntries ae ON (pc.postingEntryId = ae.id OR pc.reversalEntryId = ae.id)
        INNER JOIN accounts a ON a.id = pc.expenseAccountId
        WHERE ae.dedupeKey LIKE 'PURCHASE_CHARGE_%'
          AND ae.entryDate >= ${from} AND ae.entryDate <= ${to}
          ${branchAe}
        GROUP BY COALESCE(a.systemRole, 'OTHER_EXPENSE')
      `),
      // عجز الخزينة اليومي المعتمد كمصروف خسائر (LOSSES) من قضايا فروقات النقد.
      db.execute(sql`
        SELECT CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'PAYMENT_OUT' THEN ae.amount
          WHEN ae.entryType = 'PAYMENT_IN' THEN -ae.amount
          ELSE ae.amount
        END), 0) AS CHAR) AS amount
        FROM cashVarianceCaseEvents cve
        INNER JOIN cashVarianceCases cvc ON cvc.id = cve.caseId
        INNER JOIN accountingEntries ae ON ae.id = cve.accountingEntryId
        WHERE cve.cashVarianceEventType = 'APPROVED'
          AND cve.cashVarianceCounterAccountRole = 'LOSSES'
          AND ae.entryDate >= ${from} AND ae.entryDate <= ${to}
          ${branchAe}
      `),
      // فروق تقريب صرف الرواتب النقدي (250 د.ع) وعكوسها حتى يتطابق LEGACY_DERIVED مع يومية ACTIVE.
      db.execute(sql`
        SELECT CAST(COALESCE(SUM(
          CASE
            WHEN prnd.payrollAccountingEventKind = 'SALARY_PAYMENT' THEN
              COALESCE(
                CAST(JSON_UNQUOTE(JSON_EXTRACT(prnd.settlementEvidence, '$.signedDifference')) AS DECIMAL(15,2)),
                ae.amount - COALESCE((
                  SELECT SUM(poa.amount) FROM payrollObligationAllocations poa
                  WHERE poa.accountingEventId = prnd.id AND poa.payrollAllocationDirection = 'APPLY'
                ), ae.amount)
              )
            WHEN prnd.payrollAccountingEventKind = 'SALARY_PAYMENT_RETURN' THEN
              -COALESCE(
                CAST(JSON_UNQUOTE(JSON_EXTRACT(prnd.settlementEvidence, '$.signedDifference')) AS DECIMAL(15,2)),
                ae.amount - COALESCE((
                  SELECT SUM(poa.amount) FROM payrollObligationAllocations poa
                  WHERE poa.accountingEventId = prnd.id AND poa.payrollAllocationDirection = 'REVERSE'
                ), ae.amount)
              )
            ELSE 0
          END
        ), 0) AS CHAR) AS amount
        FROM payrollAccountingEvents prnd
        INNER JOIN accountingEntries ae ON ae.id = prnd.accountingEntryId
        WHERE prnd.payrollAccountingEventKind IN ('SALARY_PAYMENT', 'SALARY_PAYMENT_RETURN')
          AND ae.entryDate >= ${from} AND ae.entryDate <= ${to}
          ${branchAe}
      `),
    ]);
    void tailPlQueries.catch(() => {});
    return prExec;
  };

  const pr = rowsOf(
    await launchTailWithPayroll(
      db.execute(sql`
        SELECT CAST(COALESCE(SUM(ae.amount), 0) AS CHAR) AS amount
        FROM payrollAccountingEvents pae
        INNER JOIN accountingEntries ae ON ae.id = pae.accountingEntryId
        WHERE pae.payrollAccountingEventKind IN (
          'ACCRUAL', 'ACCRUAL_REVERSAL', 'EOS_SETTLEMENT', 'EOS_SETTLEMENT_REVERSAL'
        )
          AND ae.entryType = 'ADJUST'
          AND ae.entryDate >= ${from} AND ae.entryDate <= ${to}
          ${branchAe}
      `),
    ),
  )[0] ?? { amount: "0" };

  const [
    [aeScanRes, exRowsRes, voucherActivity],
    [
      manualPlRes,
      consignmentCogsVal,
      accrualExpenseRes,
      purchaseChargeRes,
      cashVarianceLossRes,
      payrollCashRoundingRes,
    ],
  ] = await Promise.all([headPlQueries, tailPlQueries]);

  const aeSummary = rowsOf(aeScanRes)[0] ?? {};
  const rawCogsStr = String(aeSummary.cogs ?? "0");
  const rawWoCogsStr = String(aeSummary.workOrderMaterialsCogs ?? "0");
  const rawMerchCogsStr =
    aeSummary.merchandiseCogs !== undefined && aeSummary.merchandiseCogs !== null
      ? String(aeSummary.merchandiseCogs)
      : money(rawCogsStr).sub(money(rawWoCogsStr)).toString();
  const rc = {
    revenue: String(aeSummary.revenue ?? "0"),
    cogs: rawCogsStr,
    workOrderMaterialsCogs: rawWoCogsStr,
    merchandiseCogs: rawMerchCogsStr,
  };
  const exRows = rowsOf(exRowsRes);
  const voucherExpenseRows = voucherActivity.expenseLines;
  const sl = rowsOf([[{ amount: String(aeSummary.stockLoss ?? "0") }]])[0] ?? {
    amount: "0",
  };
  const woWasteRow = { amount: String(aeSummary.woWaste ?? "0") };
  const woRetroLossOffsetRow = {
    amount: String(aeSummary.woRetroLossOffset ?? "0"),
  };
  const prl = { amount: String(aeSummary.purchRetLanded ?? "0") };
  const prv = { amount: String(aeSummary.purchRetPriceVar ?? "0") };
  const dpl = { amount: String(aeSummary.assetDispPl ?? "0") };
  const dep = { amount: String(aeSummary.depreciation ?? "0") };
  const dl = { amount: String(aeSummary.deliveryCost ?? "0") };
  const xf = { amount: String(aeSummary.exchangeFee ?? "0") };
  const xfx = { amount: String(aeSummary.exchangeFxDiff ?? "0") };
  const stk = { amount: String(aeSummary.stocktakeProfit ?? "0") };
  const iqd = { amount: String(aeSummary.iqdRoundingProfit ?? "0") };
  const revalRow = { amount: String(aeSummary.revalProfit ?? "0") };
  const gf = { amount: String(aeSummary.giftCost ?? "0") };
  const digitalWriteoff = { amount: String(aeSummary.digitalWriteoff ?? "0") };
  const digitalWalletAdjGain = money(String(aeSummary.digitalWalletAdjGain ?? "0"));
  const digitalWalletAdjLoss = money(String(aeSummary.digitalWalletAdjLoss ?? "0"));
  const sadaqahRow = { amount: String(aeSummary.sadaqahCost ?? "0") };
  const fulfillmentCostRows = [
    ...(money(String(aeSummary.aftercareQualityCost ?? "0")).isZero()
      ? []
      : [{ category: "AFTERCARE_QUALITY", amount: String(aeSummary.aftercareQualityCost) }]),
    ...(money(String(aeSummary.fulfillmentExternalCost ?? "0")).isZero()
      ? []
      : [{ category: "FULFILLMENT_EXTERNAL_COST", amount: String(aeSummary.fulfillmentExternalCost) }]),
  ];
  const accrualExpenseRows = rowsOf(accrualExpenseRes) as Array<{
    kind: string;
    amount: string;
  }>;
  const purchaseChargeRows = rowsOf(purchaseChargeRes) as Array<{
    role: string;
    amount: string;
  }>;
  const cashVarianceLossRow = rowsOf(cashVarianceLossRes)[0] ?? {
    amount: "0",
  };
  const payrollCashRoundingRow = rowsOf(payrollCashRoundingRes)[0] ?? {
    amount: "0",
  };
  const custodyRecoveryNetRevenue = money(
    String(aeSummary.custodyRecoveryNetRevenue ?? "0"),
  );
  const eosOffsetNetRevenue = money(
    String(aeSummary.eosOffsetNetRevenue ?? "0"),
  );
  const payrollReceivableWaiverAmt = money(
    String(aeSummary.payrollReceivableWaiver ?? "0"),
  );
  const commissionClawbackNetAmt = money(
    String(aeSummary.commissionClawbackNetExpense ?? "0"),
  );
  const manualPlRows = rowsOf(manualPlRes) as Array<{
    role: string;
    debit: string;
    credit: string;
  }>;

  let manualRevenue = money(0);
  let manualCogs = money(0);
  let manualExpensesTotal = money(0);
  const manualExpenseLines: PLLine[] = [];
  for (const row of manualPlRows) {
    const role = String(row.role);
    const debit = money(row.debit ?? 0);
    const credit = money(row.credit ?? 0);
    if (JOURNAL_REVENUE_ROLES.has(role)) {
      manualRevenue = manualRevenue.add(credit.sub(debit));
    }
    if (role === "COGS") {
      manualCogs = manualCogs.add(debit.sub(credit));
    }
    if (JOURNAL_EXPENSE_ROLES.has(role)) {
      const amount = debit.sub(credit);
      if (!amount.isZero()) {
        manualExpenseLines.push({
          key: `MANUAL_JOURNAL:${role}`,
          label: JOURNAL_ROLE_AR[role] ?? role,
          amount: toDbMoney(amount),
        });
        manualExpensesTotal = manualExpensesTotal.add(amount);
      }
    }
  }

  let purchaseChargeCogs = money(0);
  const purchaseChargeExpenseLines: PLLine[] = [];
  let purchaseChargeExpensesTotal = money(0);
  for (const pcRow of purchaseChargeRows) {
    const role = String(pcRow.role ?? "OTHER_EXPENSE");
    const amt = money(pcRow.amount ?? 0);
    if (amt.isZero()) continue;
    if (role === "COGS") {
      purchaseChargeCogs = purchaseChargeCogs.add(amt);
    } else {
      purchaseChargeExpenseLines.push({
        key: `PURCHASE_CHARGE:${role}`,
        label: JOURNAL_ROLE_AR[role] ?? "مصاريف شراء وشحن وكمرك",
        amount: toDbMoney(amt),
      });
      purchaseChargeExpensesTotal = purchaseChargeExpensesTotal.add(amt);
    }
  }

  const consignmentCogsAmount = money(consignmentCogsVal ?? 0);
  const merchandiseCogsAmount = money(rc.merchandiseCogs ?? 0).plus(
    purchaseChargeCogs,
  );
  const workOrderMaterialsCogsAmount = money(rc.workOrderMaterialsCogs ?? 0);
  const workOrderWasteAmount = money(woWasteRow.amount ?? 0);

  const revenue = money(rc.revenue ?? 0)
    .plus(custodyRecoveryNetRevenue)
    .plus(eosOffsetNetRevenue)
    .plus(digitalWalletAdjGain)
    .plus(voucherActivity.revenue)
    .plus(manualRevenue);
  const cogs = money(rc.cogs ?? 0)
    .plus(purchaseChargeCogs)
    .plus(consignmentCogsAmount)
    .plus(manualCogs);
  const grossProfit = revenue.sub(cogs);

  const expenseLines: PLLine[] = exRows.map((r) => ({
    key: String(r.category),
    label: EXPENSE_CATEGORY_AR[String(r.category)] ?? String(r.category),
    amount: toDbMoney(money(r.amount ?? 0)),
  }));
  let totalExpenses = exRows.reduce(
    (acc, r) => acc.add(money(r.amount ?? 0)),
    money(0),
  );

  for (const ar of accrualExpenseRows) {
    const amt = money(ar.amount ?? 0);
    if (amt.isZero()) continue;
    const isShipping = ar.kind === "PURCHASE_SHIPPING";
    expenseLines.push({
      key: isShipping
        ? "ACCRUED_PURCHASE_SHIPPING"
        : "ACCRUED_ASSET_MAINTENANCE",
      label: isShipping
        ? "شحن وكمرك مشتريات مستحق"
        : "صيانة أصول ثابتة",
      amount: toDbMoney(amt),
    });
    totalExpenses = totalExpenses.add(amt);
  }

  for (const pcl of purchaseChargeExpenseLines) {
    expenseLines.push(pcl);
  }
  totalExpenses = totalExpenses.add(purchaseChargeExpensesTotal);

  for (const row of fulfillmentCostRows) {
    const amount = money(row.amount ?? 0);
    if (amount.isZero()) continue;
    const quality = row.category === "AFTERCARE_QUALITY";
    expenseLines.push({
      key: String(row.category),
      label: quality
        ? "تكلفة معالجة النقص والجودة"
        : "تكلفة التجهيز والتعهيد الخارجي",
      amount: toDbMoney(amount),
    });
    totalExpenses = totalExpenses.plus(amount);
  }

  for (const vr of voucherExpenseRows) {
    const amt = money(vr.amount ?? 0);
    if (!amt.isZero()) {
      const cat = String(vr.category);
      if (cat === "الرواتب والأجور" || cat === "SALARIES") {
        const existingSalaries = expenseLines.find((l) => l.key === "SALARIES");
        if (existingSalaries) {
          const merged = money(existingSalaries.amount).add(amt);
          if (merged.isZero()) {
            expenseLines.splice(expenseLines.indexOf(existingSalaries), 1);
          } else {
            existingSalaries.amount = toDbMoney(merged);
          }
        } else {
          expenseLines.push({
            key: "SALARIES",
            label: "الرواتب والأجور",
            amount: toDbMoney(amt),
          });
        }
      } else if (cat === "عجز خزينة معتمد" || cat === "CASH_VARIANCE_LOSS") {
        const existingLoss = expenseLines.find(
          (l) => l.key === "CASH_VARIANCE_LOSS",
        );
        if (existingLoss) {
          const merged = money(existingLoss.amount).add(amt);
          if (merged.isZero()) {
            expenseLines.splice(expenseLines.indexOf(existingLoss), 1);
          } else {
            existingLoss.amount = toDbMoney(merged);
          }
        } else {
          expenseLines.push({
            key: "CASH_VARIANCE_LOSS",
            label: "عجز خزينة معتمد",
            amount: toDbMoney(amt),
          });
        }
      } else {
        expenseLines.push({
          key: `VOUCHER:${cat}`,
          label: EXPENSE_CATEGORY_AR[cat] ?? cat,
          amount: toDbMoney(amt),
        });
      }
      totalExpenses = totalExpenses.add(amt);
    }
  }

  const payroll = money(pr.amount ?? 0);
  const prodLaborAbsorption = money(String(aeSummary.prodLaborAbsorption ?? "0"));
  // العكس في فترة لاحقة يجب أن يظهر كتخفيض مصروف، لا أن يختفي لأن صافي الفترة سالب.
  if (!payroll.isZero()) {
    expenseLines.push({
      key: "PAYROLL",
      label: "تكلفة الرواتب المستحقّة",
      amount: toDbMoney(payroll),
    });
    totalExpenses = totalExpenses.add(payroll);
  }
  if (!prodLaborAbsorption.isZero()) {
    const netLaborOffset = prodLaborAbsorption.neg();
    expenseLines.push({
      key: "PRODUCTION_LABOR_ABSORPTION",
      label: "رسملة عمالة الإنتاج المحوّلة للمخزون",
      amount: toDbMoney(netLaborOffset),
    });
    totalExpenses = totalExpenses.add(netLaborOffset);
  }

  if (!payrollReceivableWaiverAmt.isZero()) {
    expenseLines.push({
      key: "PAYROLL_RECEIVABLE_WAIVER",
      label: "إعفاء ذمم استرداد رواتب",
      amount: toDbMoney(payrollReceivableWaiverAmt),
    });
    totalExpenses = totalExpenses.add(payrollReceivableWaiverAmt);
  }

  if (!commissionClawbackNetAmt.isZero()) {
    const existingSalaries = expenseLines.find((l) => l.key === "SALARIES");
    if (existingSalaries) {
      const merged = money(existingSalaries.amount).add(commissionClawbackNetAmt);
      if (merged.isZero()) {
        expenseLines.splice(expenseLines.indexOf(existingSalaries), 1);
      } else {
        existingSalaries.amount = toDbMoney(merged);
      }
    } else {
      expenseLines.push({
        key: "SALARIES",
        label: "الرواتب والأجور",
        amount: toDbMoney(commissionClawbackNetAmt),
      });
    }
    totalExpenses = totalExpenses.add(commissionClawbackNetAmt);
  }

  const payrollCashRounding = money(payrollCashRoundingRow.amount ?? 0);
  if (!payrollCashRounding.isZero()) {
    expenseLines.push({
      key: "CASH_ROUNDING_DIFF",
      label: "فروق تقريب نقد الرواتب (250 د.ع)",
      amount: toDbMoney(payrollCashRounding),
    });
    totalExpenses = totalExpenses.add(payrollCashRounding);
  }

  // خسائر المخزون (نثرية + تلف إنتاج) — سطر مستقلّ يضمن عدم تضخيم صافي الربح بإغفالها.
  const stockLoss = money(sl.amount ?? 0);
  if (!stockLoss.isZero()) {
    expenseLines.push({
      key: "STOCK_LOSS",
      label: "نثرية وتلف (مخزون)",
      amount: toDbMoney(stockLoss),
    });
    totalExpenses = totalExpenses.add(stockLoss);
  }

  if (!workOrderWasteAmount.isZero()) {
    expenseLines.push({
      key: "WORK_ORDER_WASTE",
      label: "هدر وتلف أوامر الشغل",
      amount: toDbMoney(workOrderWasteAmount),
    });
    totalExpenses = totalExpenses.add(workOrderWasteAmount);
  }

  // توثيق COST_ONLY التاريخي: مدين COGS / دائن LOSSES. أُضيف طرف COGS أعلاه ضمن WO-RETRO-COGS،
  // وهذا السطر يعكس طرف الخسائر (مصروف سالب) كي لا يُحتسب استهلاكٌ امتصّه الجرد مرّتين.
  const woRetroLossOffset = money(woRetroLossOffsetRow.amount ?? 0);
  if (!woRetroLossOffset.isZero()) {
    const expenseEffect = woRetroLossOffset.neg();
    expenseLines.push({
      key: "WO_RETRO_LOSS_RECLASS",
      label: "إعادة تصنيف خسائر جرد إلى تكلفة مواد أوامر الشغل",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  const cashVarianceLoss = money(cashVarianceLossRow.amount ?? 0);
  if (!cashVarianceLoss.isZero()) {
    const existingLoss = expenseLines.find(
      (l) => l.key === "CASH_VARIANCE_LOSS",
    );
    if (existingLoss) {
      const merged = money(existingLoss.amount).add(cashVarianceLoss);
      if (merged.isZero()) {
        expenseLines.splice(expenseLines.indexOf(existingLoss), 1);
      } else {
        existingLoss.amount = toDbMoney(merged);
      }
    } else {
      expenseLines.push({
        key: "CASH_VARIANCE_LOSS",
        label: "عجز خزينة معتمد",
        amount: toDbMoney(cashVarianceLoss),
      });
    }
    totalExpenses = totalExpenses.add(cashVarianceLoss);
  }

  // GIFT_OUT (G-م٢): هدايا وترويج للعملاء بالكلفة — سطر مصروف مستقلّ يَخفض صافي الربح.
  const giftExpense = money(gf.amount ?? 0);
  if (!giftExpense.isZero()) {
    expenseLines.push({
      key: "GIFTS",
      label: "هدايا وترويج",
      amount: toDbMoney(giftExpense),
    });
    totalExpenses = totalExpenses.add(giftExpense);
  }

  const digitalWriteoffExpense = money(digitalWriteoff.amount ?? 0);
  if (!digitalWriteoffExpense.isZero()) {
    expenseLines.push({
      key: "DIGITAL_CARD_WRITEOFF",
      label: "خسائر بطاقات رقمية غير مثبتة",
      amount: toDbMoney(digitalWriteoffExpense),
    });
    totalExpenses = totalExpenses.add(digitalWriteoffExpense);
  }

  if (!digitalWalletAdjLoss.isZero()) {
    expenseLines.push({
      key: "DIGITAL_WALLET_ADJUSTMENT_LOSS",
      label: "خسائر تسوية محافظ البطاقات الرقمية",
      amount: toDbMoney(digitalWalletAdjLoss),
    });
    totalExpenses = totalExpenses.add(digitalWalletAdjLoss);
  }

  const sadaqahExpense = money(sadaqahRow.amount ?? 0);
  if (!sadaqahExpense.isZero()) {
    expenseLines.push({
      key: "SADAQAH",
      label: "الصدقات والتكافل المجتمعي",
      amount: toDbMoney(sadaqahExpense),
    });
    totalExpenses = totalExpenses.add(sadaqahExpense);
  }

  // خسائر شحن/كمرك مرتجعات الشراء — سطر مستقلّ يَخفض صافي الربح (الشحن الوارد غير مسترد عند الإرجاع).
  const purchReturnLandedLoss = money(prl.amount ?? 0);
  if (!purchReturnLandedLoss.isZero()) {
    expenseLines.push({
      key: "PURCH_RETURN_LANDED",
      label: "خسائر شحن/كمرك مرتجعات الشراء",
      amount: toDbMoney(purchReturnLandedLoss),
    });
    totalExpenses = totalExpenses.add(purchReturnLandedLoss);
  }

  const purchaseReturnPriceVariance = money(prv.amount ?? 0); // موجب=مكسب
  if (!purchaseReturnPriceVariance.isZero()) {
    const expenseEffect = purchaseReturnPriceVariance.neg();
    expenseLines.push({
      key: "PURCH_RETURN_PRICE_VARIANCE",
      label: "فرق سعر مرتجع الشراء عن متوسط المخزون",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  // FI-02: مصروف إهلاك الأصول الثابتة (غير نقديّ) — سطر مستقلّ يَخفض صافي الربح.
  const depExpense = money(dep.amount ?? 0);
  if (!depExpense.isZero()) {
    expenseLines.push({
      key: "DEPRECIATION",
      label: "إهلاك الأصول الثابتة",
      amount: toDbMoney(depExpense),
    });
    totalExpenses = totalExpenses.add(depExpense);
  }

  for (const ml of manualExpenseLines) {
    expenseLines.push(ml);
  }
  totalExpenses = totalExpenses.add(manualExpensesTotal);

  // delivery-cod: أجور توصيل وعجز مناديب — سطر مستقلّ يَخفض صافي الربح (وإلا يُبالَغ في الربح).
  const deliveryLoss = money(dl.amount ?? 0);
  if (!deliveryLoss.isZero()) {
    expenseLines.push({
      key: "DELIVERY_COST",
      label: "أجور توصيل وعجز مناديب",
      amount: toDbMoney(deliveryLoss),
    });
    totalExpenses = totalExpenses.add(deliveryLoss);
  }

  // FA-02: أثر صافٍ على الربح — الخسارة مصروفٌ موجب يَرفع totalExpenses، والربح سالبٌ (دخل) يَخفضه؛
  // وفي الحالتين netProfit = grossProfit − totalExpenses يَعكس ربح/خسارة الأصل صحيحاً.
  const disposalPL = money(dpl.amount ?? 0); // موجب=ربح، سالب=خسارة
  if (!disposalPL.isZero()) {
    const expenseEffect = disposalPL.neg();
    expenseLines.push({
      key: "ASSET_DISPOSAL_PL",
      label: "صافي ربح/خسارة بيع أصول",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  // exchange-house: عمولات صيرفة — سطر مصروف مستقلّ.
  const exchangeFee = money(xf.amount ?? 0);
  if (!exchangeFee.isZero()) {
    expenseLines.push({
      key: "EXCHANGE_FEE",
      label: "عمولات صيرفة",
      amount: toDbMoney(exchangeFee),
    });
    totalExpenses = totalExpenses.add(exchangeFee);
  }

  // exchange-house: صافي فرق صرف العملات — موجب=مكسب (دخل يَخفض المصروفات)، سالب=خسارة (يَرفعها). نمط ASSET_DISP_PL.
  const exchangeFx = money(xfx.amount ?? 0); // موجب=مكسب
  if (!exchangeFx.isZero()) {
    const expenseEffect = exchangeFx.neg();
    expenseLines.push({
      key: "EXCHANGE_FX_DIFF",
      label: "صافي فرق صرف العملات",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  // STOCKTAKE: أثر فروقات الجرد على الربح — profit موقَّع (سالب=عجز)؛ التأثير كمصروف = −profit
  // (عجز ⇒ مصروف موجب يَخفض الربح، زيادة ⇒ مصروف سالب يَرفعه). نمط ASSET_DISP_PL/EXCHANGE_FX.
  const stocktakePL = money(stk.amount ?? 0);
  if (!stocktakePL.isZero()) {
    const expenseEffect = stocktakePL.neg();
    expenseLines.push({
      key: "STOCKTAKE_ADJUST",
      label: "تسويات الجرد (عجز/زيادة)",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  // IQD-ROUND: أثر تقريب النقد على الربح — profit موقَّع؛ التأثير كمصروف = −profit.
  const iqdRoundPL = money(iqd.amount ?? 0);
  if (!iqdRoundPL.isZero()) {
    const expenseEffect = iqdRoundPL.neg();
    expenseLines.push({
      key: "IQD_ROUNDING",
      label: "تقريب النقد العراقي",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  // INVENTORY-REVALUATION (H3): أثر إعادة تقييم المخزون على الربح — profit موقَّع؛ التأثير كمصروف
  // = −profit (مكسب ⇒ مصروف سالب يَرفع الربح، خسارة ⇒ مصروف موجب يَخفضه). نمط STOCKTAKE/IQD.
  const revalPL = money(revalRow.amount ?? 0);
  if (!revalPL.isZero()) {
    const expenseEffect = revalPL.neg();
    expenseLines.push({
      key: "INVENTORY_REVALUATION",
      label: "إعادة تقييم المخزون",
      amount: toDbMoney(expenseEffect),
    });
    totalExpenses = totalExpenses.add(expenseEffect);
  }

  const netProfit = grossProfit.sub(totalExpenses);

  return {
    accountingBasis: "LEGACY_DERIVED",
    revenue: toDbMoney(revenue),
    cogs: toDbMoney(cogs),
    cogsBreakdown: {
      merchandiseCogs: toDbMoney(merchandiseCogsAmount),
      workOrderMaterialsCogs: toDbMoney(workOrderMaterialsCogsAmount),
      consignmentCogs: toDbMoney(consignmentCogsAmount),
      manualJournalCogs: toDbMoney(manualCogs),
      workOrderWaste: toDbMoney(workOrderWasteAmount),
    },
    grossProfit: toDbMoney(grossProfit),
    grossMarginPct: marginPct(grossProfit, revenue),
    expenseLines,
    totalExpenses: toDbMoney(totalExpenses),
    netProfit: toDbMoney(netProfit),
    netMarginPct: marginPct(netProfit, revenue),
  };
}

export async function getProfitAndLoss(opts: {
  from: string;
  to: string;
  branchId?: number;
  compareFrom?: string;
  compareTo?: string;
}): Promise<ProfitLossResult> {
  const current = await plSnapshot(opts.from, opts.to, opts.branchId);
  const result: ProfitLossResult = {
    period: { from: opts.from, to: opts.to },
    current,
  };
  if (opts.compareFrom && opts.compareTo) {
    result.comparePeriod = { from: opts.compareFrom, to: opts.compareTo };
    result.previous = await plSnapshot(
      opts.compareFrom,
      opts.compareTo,
      opts.branchId,
    );
  }
  return result;
}

/* ============================ دفتر اليومية / الأستاذ ============================ */

export interface LedgerRow {
  id: number;
  entryDate: string;
  entryType: string;
  branchId: number | null;
  branchName: string | null;
  revenue: string;
  cost: string;
  profit: string;
  amount: string;
  partyName: string | null;
  invoiceId: number | null;
  invoiceNumber: string | null;
  purchaseOrderId: number | null;
  notes: string | null;
  receiptId: number | null;
  voucherNumber: string | null;
  receiptReferenceNumber: string | null;
  receiptDirection: "IN" | "OUT" | null;
  paymentMethod: string | null;
  cashBucket: "DRAWER" | "TREASURY" | null;
  receiptStatus: string | null;
  receiptApprovalStatus: string | null;
  receiptBranchId: number | null;
  shiftId: number | null;
  shiftOwnerName: string | null;
  createdBy: number | null;
  createdByName: string | null;
  receiptCreatedBy: number | null;
  receiptCreatedByName: string | null;
  approvedBy: number | null;
  approvedByName: string | null;
  approvedAt: string | null;
  createdAt: string;
  dedupeKey: string | null;
  integrityWarnings: string[];
}

export interface GeneralLedgerResult {
  rows: LedgerRow[];
  total: number;
  totals: { revenue: string; cost: string; profit: string; amount: string };
}

const LEDGER_ENTRY_TYPES = [
  "SALE",
  "PURCHASE",
  "PAYMENT_IN",
  "PAYMENT_OUT",
  "RETURN",
  "ADJUST",
  "OPENING",
  "INTERNAL_USE",
  "WASTAGE",
  "GIFT_OUT",
  "CASH_HANDOVER",
  "CASH_TRANSFER_OUT",
  "CASH_TRANSFER_IN",
  "SHIFT_FLOAT_OUT",
  "TREASURY_FUNDING",
  "DELIVERY_DISPATCH",
  "DELIVERY_REMIT",
  "DELIVERY_FEE",
  "DELIVERY_FEE_HELD",
  "DELIVERY_WRITEOFF",
  "EXCHANGE_DEPOSIT",
  "EXCHANGE_WITHDRAW",
  "EXCHANGE_FX_BUY",
  "EXCHANGE_SETTLE",
  "EXCHANGE_FEE",
  "EXCHANGE_FX_DIFF",
  "DIGITAL_WALLET_DEPOSIT",
  "DIGITAL_WALLET_WITHDRAWAL",
  "DIGITAL_WALLET_CONSUMPTION",
  "DIGITAL_WALLET_REVERSAL",
  "DIGITAL_WALLET_ADJUSTMENT",
  "DIGITAL_WRITEOFF",
] as const;

export async function getGeneralLedger(opts: {
  from: string;
  to: string;
  branchId?: number;
  entryTypes?: string[];
  /** بحث نصّي حرّ — الطرف (عميل/مورّد)/الملاحظات/رقم الفاتورة المرتبطة. */
  q?: string;
  limit?: number;
  offset?: number;
}): Promise<GeneralLedgerResult> {
  const db = getDb();
  if (!db)
    return {
      rows: [],
      total: 0,
      totals: { revenue: "0", cost: "0", profit: "0", amount: "0" },
    };

  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 2000);
  const offset = Math.max(opts.offset ?? 0, 0);

  const conds = [
    sql`ae.entryDate >= ${opts.from}`,
    sql`ae.entryDate <= ${opts.to}`,
  ];
  if (opts.branchId) conds.push(sql`ae.branchId = ${opts.branchId}`);
  const types = (opts.entryTypes ?? []).filter((t) =>
    (LEDGER_ENTRY_TYPES as readonly string[]).includes(t),
  );
  if (types.length) {
    conds.push(
      sql`ae.entryType IN (${sql.join(
        types.map((t) => sql`${t}`),
        sql`, `,
      )})`,
    );
  }
  const q = opts.q?.trim();
  if (q) {
    // EXISTS بدل الاعتماد على أسماء أعمدة الجداول المُنضَمّة — الاستعلامان (الصفوف والإجماليات)
    // لا يشتركان بنفس الـJOINs (الإجماليات على accountingEntries وحدها)، فالبحث يجب أن يعمل من
    // customerId/supplierId/invoiceId الخام مباشرةً بلا افتراض وجود alias الجدول المُنضَمّ.
    const like = `%${q}%`;
    conds.push(sql`(
      ae.notes LIKE ${like}
      OR EXISTS (SELECT 1 FROM customers c2 WHERE c2.id = ae.customerId AND c2.name LIKE ${like})
      OR EXISTS (SELECT 1 FROM suppliers s2 WHERE s2.id = ae.supplierId AND s2.name LIKE ${like})
      OR EXISTS (SELECT 1 FROM invoices i2 WHERE i2.id = ae.invoiceId AND i2.invoiceNumber LIKE ${like})
    )`);
  }
  const where = sql.join(conds, sql` AND `);

  const rawRows = rowsOf(
    await db.execute(sql`
      SELECT
        ae.id AS id,
        DATE_FORMAT(ae.entryDate, '%Y-%m-%d') AS entryDate,
        ae.entryType AS entryType,
        ae.branchId AS branchId,
        b.name AS branchName,
        CAST(ae.revenue AS CHAR) AS revenue,
        CAST(ae.cost AS CHAR) AS cost,
        CAST(ae.profit AS CHAR) AS profit,
        CAST(ae.amount AS CHAR) AS amount,
        COALESCE(c.name, s.name) AS partyName,
        ae.invoiceId AS invoiceId,
        i.invoiceNumber AS invoiceNumber,
        ae.purchaseOrderId AS purchaseOrderId,
        ae.notes AS notes,
        ae.receiptId AS receiptId,
        r.voucherNumber AS voucherNumber,
        r.referenceNumber AS receiptReferenceNumber,
        r.direction AS receiptDirection,
        r.paymentMethod AS paymentMethod,
        r.cashBucket AS cashBucket,
        r.receiptStatus AS receiptStatus,
        r.receiptApprovalStatus AS receiptApprovalStatus,
        r.branchId AS receiptBranchId,
        r.shiftId AS shiftId,
        shiftOwner.name AS shiftOwnerName,
        ae.createdBy AS createdBy,
        COALESCE(ae.createdByNameSnapshot, entryUser.name, entryUser.username) AS createdByName,
        r.createdBy AS receiptCreatedBy,
        COALESCE(receiptUser.name, receiptUser.username) AS receiptCreatedByName,
        r.approvedBy AS approvedBy,
        COALESCE(approver.name, approver.username) AS approvedByName,
        DATE_FORMAT(r.approvedAt, '%Y-%m-%d %H:%i:%s') AS approvedAt,
        DATE_FORMAT(ae.createdAt, '%Y-%m-%d %H:%i:%s') AS createdAt,
        ae.dedupeKey AS dedupeKey
      FROM accountingEntries ae
      LEFT JOIN branches b ON b.id = ae.branchId
      LEFT JOIN customers c ON c.id = ae.customerId
      LEFT JOIN suppliers s ON s.id = ae.supplierId
      LEFT JOIN invoices i ON i.id = ae.invoiceId
      LEFT JOIN receipts r ON r.id = ae.receiptId
      LEFT JOIN users entryUser ON entryUser.id = ae.createdBy
      LEFT JOIN users receiptUser ON receiptUser.id = r.createdBy
      LEFT JOIN users approver ON approver.id = r.approvedBy
      LEFT JOIN shifts sh ON sh.id = r.shiftId
      LEFT JOIN users shiftOwner ON shiftOwner.id = sh.userId
      WHERE ${where}
      ORDER BY ae.entryDate DESC, ae.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  ) as Array<Omit<LedgerRow, "integrityWarnings">>;

  const rows: LedgerRow[] = rawRows.map((row) => {
    const integrityWarnings: string[] = [];
    if (!row.createdBy && !row.createdByName && !row.receiptCreatedBy)
      integrityWarnings.push("ACTOR_MISSING");
    if (row.receiptId && !row.receiptStatus)
      integrityWarnings.push("RECEIPT_MISSING");
    if (
      row.paymentMethod === "CASH" &&
      row.cashBucket === "DRAWER" &&
      !row.shiftId
    ) {
      integrityWarnings.push("DRAWER_SHIFT_MISSING");
    }
    if (row.receiptApprovalStatus && row.receiptApprovalStatus !== "APPROVED") {
      integrityWarnings.push("APPROVAL_INCOMPLETE");
    }
    if (
      row.branchId &&
      row.receiptBranchId &&
      row.branchId !== row.receiptBranchId
    ) {
      integrityWarnings.push("BRANCH_MISMATCH");
    }
    return { ...row, integrityWarnings };
  });

  const totalsRow = rowsOf(
    await db.execute(sql`
      SELECT
        COUNT(*) AS cnt,
        CAST(COALESCE(SUM(ae.revenue), 0) AS CHAR) AS revenue,
        CAST(COALESCE(SUM(ae.cost), 0) AS CHAR) AS cost,
        CAST(COALESCE(SUM(ae.profit), 0) AS CHAR) AS profit,
        CAST(COALESCE(SUM(ae.amount), 0) AS CHAR) AS amount
      FROM accountingEntries ae
      WHERE ${where}
    `),
  )[0] ?? { cnt: 0, revenue: "0", cost: "0", profit: "0", amount: "0" };

  return {
    rows,
    total: Number(totalsRow.cnt ?? 0),
    totals: {
      revenue: toDbMoney(money(totalsRow.revenue ?? 0)),
      cost: toDbMoney(money(totalsRow.cost ?? 0)),
      profit: toDbMoney(money(totalsRow.profit ?? 0)),
      amount: toDbMoney(money(totalsRow.amount ?? 0)),
    },
  };
}

/* ============================ المركز المالي (ميزان مراجعة + ميزانية) ============================ */
// لقطة أرصدة مبسّطة/مشتقّة. ⚠️ الأرصدة (مدينون/دائنون) على مستوى الشركة (الحقل company-wide في
// customers/suppliers)؛ النقد والمخزون حسب الفرع المحدّد. حقوق الملكية مشتقّة (أصول − خصوم) ⇒
// الميزانية تتوازن بناءً. النقد تقديريّ (صافي المقبوضات COMPLETED). الأصول بصافي القيمة الدفترية
// NBV (التكلفة − الإهلاك المتراكم المُرحَّل، FI-02).

export interface FinancialPosition {
  cash: string;
  card: string;
  check: string;
  transfer: string;
  wallet: string;
  /**
   * مراجعة PR #495 — **رصيد زين (TELECOM)**: طريقة دفعٍ خامسة أدخلتها منظومة الاستقبال، ورصيدها
   * أصلٌ حقيقيّ مشتقّ (نفس تعريف `cardAccountService`: Σ الإيصالات المعتمدة الموقَّعة). كانت
   * التجميعات تعدّ CASH/CARD/CHECK/TRANSFER/WALLET فقط ⇒ كلّ قبضِ رصيدٍ يرفع النقدَ صفراً
   * ويُبخَس به إجمالي الأصول وحقوق الملكية بكامل الرصيد المستحقّ لدى زين.
   */
  telecom: string;
  digitalWalletAsset: string; // رصيدنا النقدي لدى مزوّدي البطاقات مسبقة الدفع
  arDebit: string; // ذمم مدينة (عملاء يدينون لنا)
  arCredit: string; // سُلف العملاء (دفعوا زيادة)
  inventory: string;
  inventoryValuation: {
    source: "LIVE" | "SNAPSHOT";
    cutoffDate: string | null;
    value: string;
    branchId: number | null;
    capturedAt: string | null;
  };
  fixedAssets: string;
  apCredit: string; // ذمم دائنة (نحن نَدين للموردين)
  apDebit: string; // سُلف للموردين
  /** صافي حساب تسوية الشراء النقدي حين يكون مديناً (مبلغ واجب الاسترداد من المورد). */
  cashPurchaseClearingDebit: string;
  /** صافي حساب تسوية الشراء النقدي حين يكون دائناً (صرف نقدي معلّق بلا ذمة مورد). */
  cashPurchaseClearingCredit: string;
  // FIN-05: سُلف العملاء على أوامر الشغل غير المُسلَّمة (عرابين مقبوضة نقداً لكن الإيراد لم يُعترف به بعد) —
  // التزامٌ على الشركة (خدمةٌ لم تُنجَز)، يقابل النقدَ الداخل فلا تتضخّم حقوق الملكية.
  // مراجعة PR #495: يشمل الآن **عرابين الطلبات المحفوظة المفتوحة** (`draftAdvances` أدناه).
  customerAdvances: string;
  /**
   * مراجعة PR #495 — عرابين المسوّدات المفتوحة (ش٤): القبض يُنشئ إيصال IN وقيد PAYMENT_IN فيرتفع
   * النقد فوراً، وعمداً لا يمسّ ذمّة العميل (المسوّدة ليست فاتورةً بعد). فبلا التزامٍ مقابل كانت
   * كلّ مسوّدةٍ ممولّة تضخّم حقوق الملكية حتى تُثبَّت أو يُردّ عربونها. = Σ(COLLECTION − REFUND)
   * على مسوّدات `OPEN` (المُثبَّتة صارت `paidAmount` على فواتيرها، والملغاة رُدّت نقداً).
   * مُفصَحٌ عنه مستقلاً **وداخلٌ** في `customerAdvances` (تبويبٌ لا تكرار).
   */
  draftAdvances: string;
  // exchange-house: صافي رصيدنا لدى الصرّافين (دينار + دولار×متوسط الكلفة) — موجب=أصل، سالب=خصم.
  exchangeDebit: string;
  exchangeCredit: string;
  /**
   * تدقيق ٦/٨ (ث٨) — **عهدة مناديب التوصيل**: مالُ فواتيرَ خرجت بضاعتُها واعتُرف بإيرادها
   * لحظة الإرسال، والنقد بيد المندوب حتى يورّده. كان **غائباً عن الأصول كلّها**: لا نقد (لا
   * إيصال بعد) ولا ذمّة عميل (فاتورة COD) ⇒ نقصٌ صامت في الأصول تبتلعه حقوق الملكية. أصلٌ
   * صريح الآن (Σ أرصدة الجهات الموجبة) — لا دينار بلا تبويب.
   */
  deliveryFloat: string;
  /**
   * مراجعة PR #495 — **الجزء المدعوم بعميلٍ مسجَّل من عهدة المناديب** (مُستبعَدٌ من الأصول أعلاه):
   * فاتورة COD بعميلٍ مسجَّل ترفع `customers.currentBalance` لحظة البيع (ذمّة مدينة) ثم يرفع
   * الإسنادُ نفسَ المبلغ في `deliveryParties.currentBalance` ⇒ جمعُهما معاً يحتسب **ذمّةً واحدة
   * مرّتين** طوال وجودها بالطريق (والتوريد يخفض الاثنين). `deliveryFloat` صار صافي العهدة **غير**
   * المدعومة بذمّةٍ (فواتير أوامر الشغل/الزبون العابر — customerId=NULL)، وهذا الحقل يُفصح عن
   * المستبعَد كي يبقى لكل دينارٍ تبويبٌ ظاهر لا حذفٌ صامت.
   */
  deliveryFloatCustomerBacked: string;
  /** ١٠/٨ — أمانات أجور توصيل قُبضت في الدرج ولم تُصرف للمندوب بعد (خصم؛ نقدها ضمن «النقد»). */
  deliveryFeeHeldLiability: string;
  /** أجور توصيل مكتسبة لجهات التوصيل ولم تُدفع بعد (SHOP؛ COUNTER ضمن الأمانات أعلاه). */
  deliveryFeeDueLiability: string;
  /** Classified pass-through claims still owed to their identified beneficiaries. */
  fulfillmentPassThroughLiability: string;
  /** Service amounts approved before operational completion; released only by recognition/refund evidence. */
  fulfillmentDeferredRevenue: string;
  /** Accrued contractor costs outside supplier trade AP (supplier AP is already included). */
  fulfillmentPayeeLiability: string;
  /** Actual customer overcollections held separately from customer trade AR. */
  fulfillmentCustomerCredit: string;
  /** صافي دائن أجر الموظفين المستحق من الدفتر المزدوج (الدائن − المدين). */
  accruedSalaryLiability: string;
  /** صافي دائن ضريبة الرواتب المطلوب تحويلها. */
  payrollTaxPayable: string;
  /** صافي دائن ضمان الموظف ورب العمل المطلوب تحويله. */
  socialSecurityPayable: string;
  /** صافي مخصص نهاية الخدمة القائم. */
  eosProvision: string;
  /** رصيد صندوق الصدقات المستحقة للصرف (التزام جاري بانتظار الصرف الشهري). */
  sadaqahPayable: string;
  /** رصيد صدقات مسترد مرحّل للمقاصة (طبيعة مدينة عند إرجاع فاتورة بعد صرف مسيّر شهرها). */
  sadaqahPrepaidAsset: string;
  /** رصيد مخصص فريضة الزكاة المستحقة (مقتطع من حقوق الملكية بانتظار الأداء). */
  zakatPayable: string;
  /** رصيد السلف المستحق على الموظفين (طبيعة مدينة). */
  employeeAdvanceReceivable: string;
  foreignCashUsdAsset: string;
  cashInTransit: string;
  workInProgress: string;
  grniLiability: string;
  accruedExpensesLiability: string;
  taxPayable: string;
  shiftVarianceSurplusLiability: string;
  dueFromBranches: string;
  dueToBranches: string;
  totalAssets: string;
  totalLiabilities: string;
  equity: string;
  /** أساس الحقوق: "FORCED_BALANCE" = موازنةُ إجبار (أصول − خصوم)، لا اشتقاقٌ من الدفتر. */
  equityBasis: "FORCED_BALANCE";
  /** وضع الدفتر المزدوج وقت اللقطة — عند "ACTIVE" توجّه الشاشةُ للميزانية النظامية المُدقّقة. */
  accountingMode: "OFF" | "SHADOW" | "ACTIVE";
  branchScoped: boolean;
  // FI-02: حارس انحراف مرئي — AR/AP يُقرآن من currentBalance القابل للتحوّل؛ نطابقه (قراءة فقط)
  // مع المُتوقَّع المُشتقّ عبر reconcile* فيظهر أيّ انحراف صامت بدل أن يُمرَّر بصمت في القوائم.
  arReconciled: boolean;
  apReconciled: boolean;
  arDriftCount: number;
  apDriftCount: number;
  /** تاريخ اللقطة المطلوب (YYYY-MM-DD) — null يعني «الآن» (الافتراضي القديم بلا تغيير). */
  asOf: string | null;
  /** يُملأ فقط حين asOf ماضٍ — يوضّح أنّ بعض البنود تبقى حاليةً (انظر تعليق asOf أدناه). */
  historicalNote: string | null;
  interbranchNote: string | null;
}

export async function getFinancialPosition(
  opts: {
    branchId?: number;
    verify?: boolean;
    asOf?: string;
    allowCompanyWideExchange?: boolean;
    executor?: DB | Tx;
  } = {},
): Promise<FinancialPosition> {
  const db = opts.executor ?? getDb();
  const zero = "0";
  const empty: FinancialPosition = {
    cash: zero,
    card: zero,
    check: zero,
    transfer: zero,
    wallet: zero,
    telecom: zero,
    digitalWalletAsset: zero,
    arDebit: zero,
    arCredit: zero,
    inventory: zero,
    inventoryValuation: { source: "LIVE", cutoffDate: opts.asOf ?? null, value: zero, branchId: opts.branchId ?? null, capturedAt: null },
    fixedAssets: zero,
    apCredit: zero,
    apDebit: zero,
    cashPurchaseClearingDebit: zero,
    cashPurchaseClearingCredit: zero,
    customerAdvances: zero,
    draftAdvances: zero,
    exchangeDebit: zero,
    exchangeCredit: zero,
    deliveryFloat: zero,
    deliveryFloatCustomerBacked: zero,
    deliveryFeeHeldLiability: zero,
    deliveryFeeDueLiability: zero,
    fulfillmentPassThroughLiability: zero,
    fulfillmentDeferredRevenue: zero,
    fulfillmentPayeeLiability: zero,
    fulfillmentCustomerCredit: zero,
    accruedSalaryLiability: zero,
    payrollTaxPayable: zero,
    socialSecurityPayable: zero,
    eosProvision: zero,
    sadaqahPayable: zero,
    sadaqahPrepaidAsset: zero,
    zakatPayable: zero,
    employeeAdvanceReceivable: zero,
    foreignCashUsdAsset: zero,
    cashInTransit: zero,
    workInProgress: zero,
    grniLiability: zero,
    accruedExpensesLiability: zero,
    taxPayable: zero,
    shiftVarianceSurplusLiability: zero,
    dueFromBranches: zero,
    dueToBranches: zero,
    totalAssets: zero,
    totalLiabilities: zero,
    equity: zero,
    equityBasis: "FORCED_BALANCE",
    accountingMode: "OFF",
    branchScoped: !!opts.branchId,
    arReconciled: true,
    apReconciled: true,
    arDriftCount: 0,
    apDriftCount: 0,
    asOf: opts.asOf ?? null,
    historicalNote: null,
    interbranchNote: null,
  };
  if (!db) return empty;

  const bId = opts.branchId;
  const asOf = opts.asOf;

  // asOf (متابعة §٩): النقد/الذمم يُعادان بناؤهما من الدفتر (accountingEntries، مؤرَّخٌ فعلياً) حتى
  // تاريخ اللقطة — مطابقةً لصيَغ reconcileCustomerBalances/reconcileSupplierBalances الثابتتَي الصحّة،
  // لكن بحدٍّ زمنيّ entryDate<=asOf بدل قراءة currentBalance الحيّ (الذي يشمل كل شيء حتى الآن دائماً).
  // ⚠️ المخزون/الأصول الثابتة/عرابين أوامر الشغل/رصيد الصيرفة **تبقى حاليةً دائماً**: لا جدول تاريخ
  // تكلفة (`costPrice` قيمة حيّة وحيدة — التكلفة «آخر تكلفة» بقرار المالك §٩)، ولا جدول حالة أوامر شغل
  // تاريخية ⇒ لا يمكن إعادة بنائها لتاريخٍ ماضٍ بلا تخمين. مطابقٌ لقرار MonthlyClosePack السابق
  // («لقطة الذمم الحالية... لا يمكن إعادة بنائها تاريخياً») — نفس الأصول تنطبق هنا؛ الفرق أنّ AR/AP/النقد
  // *يمكن* بناؤها من الدفتر فبُنيت، وما تبقّى مُفصَحٌ عنه بـhistoricalNote بدل أن يُعرَض بصمت كأنه تاريخيّ.
  const isHistorical = !!asOf;
  const reconstructSubledgersFromEntries = isHistorical || Boolean(bId);

  let ar: { d?: string; c?: string };
  let ap: { c?: string; d?: string };
  let cashRow: {
    cash?: string;
    card?: string;
    cheque?: string;
    transfer?: string;
    wallet?: string;
    telecom?: string;
  };

  if (reconstructSubledgersFromEntries) {
    ar = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN t.net > 0 THEN t.net ELSE 0 END), 0) AS CHAR) AS d,
        CAST(COALESCE(SUM(CASE WHEN t.net < 0 THEN -t.net ELSE 0 END), 0) AS CHAR) AS c
      FROM (
        SELECT u.customerId AS customerId, SUM(u.net) AS net
        FROM (
          SELECT ae.customerId AS customerId, SUM(CASE
            WHEN ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_ACCRUAL:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_CANCEL:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_PARTIAL_RETURN:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_STORE_CREDIT:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COURIER_CANCEL:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_SHORTFALL_CANCEL:%' THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COLLECTION:%' THEN -COALESCE((
              SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp
              WHERE fcp.receiptId = ae.receiptId AND fcp.kind = 'COLLECTION'
            ), 0)
            WHEN ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:%'
              OR ae.dedupeKey LIKE 'FULFILLMENT_COURIER_EXCESS:%' THEN 0
            WHEN ae.entryType = 'SALE' THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'RETURN' AND ae.supplierId IS NULL THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'ADJUST' AND (
              ae.dedupeKey LIKE 'ADJUST:IQD:%'
              OR ae.dedupeKey LIKE 'INVOICE_CORRECTION_CUSTOMER_RECLASS:%'
              OR ae.dedupeKey LIKE 'CHARGE_CORRECTION_CUSTOMER_RECLASS:%'
              OR ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_OUT:%'
              OR ae.dedupeKey LIKE 'NO-RECEIPT-CREDIT:%'
              OR ae.dedupeKey LIKE 'WO_REISSUE_DEPOSIT_CARRYOVER:%'
            ) THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'ADJUST' AND (
              ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_IN:%'
              OR ae.dedupeKey LIKE 'AR_BAD_DEBT_WRITEOFF:%'
            ) THEN -CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'DELIVERY_REMIT' AND (
              ae.dedupeKey LIKE 'INVOICE_AMEND_CUSTODY:%'
              OR ae.dedupeKey LIKE 'DELIVERY_RETURN:%'
            ) THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'PAYMENT_IN' THEN -CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'PAYMENT_OUT' THEN CAST(ae.amount AS DECIMAL(15,2))
            WHEN ae.entryType = 'OPENING' THEN CAST(ae.amount AS DECIMAL(15,2))
            ELSE 0 END) AS net
          FROM accountingEntries ae
          WHERE ae.customerId IS NOT NULL
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
            AND ${entryNotHoldReceiptCond(sql`ae.receiptId`)}
            AND (ae.notes IS NULL OR (ae.notes NOT LIKE '[DRAFT_DEPOSIT:%' AND ae.notes NOT LIKE '[WO_DEPOSIT:%'))
          GROUP BY ae.customerId
          UNION ALL
          SELECT sae.customerId AS customerId,
            -SUM(CAST(op.amount AS DECIMAL(15,2))) AS net
          FROM orderPayments op
          INNER JOIN accountingEntries sae
            ON sae.invoiceId = op.appliedId
            AND sae.entryType = 'SALE'
          WHERE op.orderPayKind = 'APPLICATION'
            AND op.orderPayAppliedKind = 'INVOICE'
            AND op.appliedId IS NOT NULL
            AND sae.customerId IS NOT NULL
            ${asOf ? sql`AND sae.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND sae.branchId = ${bId}` : sql``}
          GROUP BY sae.customerId
          UNION ALL
          SELECT sae.customerId AS customerId,
            -SUM(CAST(wo.deposit AS DECIMAL(15,2))) AS net
          FROM workOrders wo
          INNER JOIN accountingEntries sae
            ON sae.invoiceId = wo.invoiceId
            AND sae.entryType = 'SALE'
          WHERE wo.invoiceId IS NOT NULL
            AND wo.deposit > 0
            AND sae.customerId IS NOT NULL
            ${asOf ? sql`AND sae.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND sae.branchId = ${bId}` : sql``}
          GROUP BY sae.customerId
          UNION ALL
          SELECT sae.customerId AS customerId,
            -SUM(CAST(ds.saleAmount AS DECIMAL(15,2))) AS net
          FROM digitalIntentSettlements ds
          INNER JOIN accountingEntries sae
            ON sae.invoiceId = ds.invoiceId
            AND sae.entryType = 'SALE'
          WHERE ds.invoiceId IS NOT NULL
            AND ds.saleAmount > 0
            AND sae.customerId IS NOT NULL
            ${asOf ? sql`AND sae.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND sae.branchId = ${bId}` : sql``}
          GROUP BY sae.customerId
          UNION ALL
          SELECT jl.customerId AS customerId,
            SUM(CAST(jl.debit AS DECIMAL(15,2)) - CAST(jl.credit AS DECIMAL(15,2))) AS net
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE jl.customerId IS NOT NULL
            AND jl.role IN ('AR', 'ACCOUNTS_RECEIVABLE')
            AND je.status = 'POSTED'
            AND je.postingProfile = 'MANUAL_JOURNAL'
            ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND COALESCE(jl.branchId, je.branchId) = ${bId}` : sql``}
          GROUP BY jl.customerId
        ) u
        GROUP BY u.customerId
      ) t
    `),
    )[0] ?? { d: "0", c: "0" };

    ap = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN t.net > 0 THEN t.net ELSE 0 END), 0) AS CHAR) AS c,
        CAST(COALESCE(SUM(CASE WHEN t.net < 0 THEN -t.net ELSE 0 END), 0) AS CHAR) AS d
      FROM (
        SELECT u.supplierId AS supplierId, SUM(u.net) AS net
        FROM (
          SELECT ae.supplierId AS supplierId, SUM(${supplierApEffectSql(AE_AP)}) AS net
          FROM accountingEntries ae
          WHERE ae.supplierId IS NOT NULL
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
          GROUP BY ae.supplierId
          UNION ALL
          SELECT jl.supplierId AS supplierId,
            SUM(CAST(jl.credit AS DECIMAL(15,2)) - CAST(jl.debit AS DECIMAL(15,2))) AS net
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE jl.supplierId IS NOT NULL
            AND jl.role IN ('AP', 'ACCOUNTS_PAYABLE')
            AND je.status = 'POSTED'
            AND je.postingProfile = 'MANUAL_JOURNAL'
            ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
            ${bId ? sql`AND COALESCE(jl.branchId, je.branchId) = ${bId}` : sql``}
          GROUP BY jl.supplierId
        ) u
        GROUP BY u.supplierId
      ) t
    `),
    )[0] ?? { c: "0", d: "0" };
  } else {
    ar = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN currentBalance > 0 THEN currentBalance ELSE 0 END), 0) AS CHAR) AS d,
        CAST(COALESCE(SUM(CASE WHEN currentBalance < 0 THEN -currentBalance ELSE 0 END), 0) AS CHAR) AS c
      FROM customers
    `),
    )[0] ?? { d: "0", c: "0" };

    ap = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN currentBalance > 0 THEN currentBalance ELSE 0 END), 0) AS CHAR) AS c,
        CAST(COALESCE(SUM(CASE WHEN currentBalance < 0 THEN -currentBalance ELSE 0 END), 0) AS CHAR) AS d
      FROM suppliers
    `),
    )[0] ?? { c: "0", d: "0" };
  }

  if (isHistorical) {

    cashRow = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'CASH' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS cash,
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'CARD' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS card,
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'CHECK' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS cheque,
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'TRANSFER' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS transfer,
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'WALLET' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS wallet,
        -- مراجعة PR #495: رصيد زين أصلٌ مثل بقية الوسائل (كان غائباً كلّياً عن اللقطة).
        CAST(COALESCE(SUM(CASE WHEN r.paymentMethod = 'TELECOM' THEN CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END ELSE 0 END), 0) AS CHAR) AS telecom
      FROM receipts r
      -- FIN-04: أساس التاريخ = تاريخ قيد الدفتر المرتبط (نفس أساس getCashFlow)، لا createdAt الخام.
      LEFT JOIN accountingEntries ae ON ae.receiptId = r.id AND ae.entryType IN ('PAYMENT_IN', 'PAYMENT_OUT')
      WHERE r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL} AND r.receiptApprovalStatus = 'APPROVED'
        AND COALESCE(ae.entryDate, DATE(r.createdAt)) <= ${asOf}
        ${bId ? sql`AND r.branchId = ${bId}` : sql``}
    `),
    )[0] ?? {
      cash: "0",
      card: "0",
      cheque: "0",
      transfer: "0",
      wallet: "0",
      telecom: "0",
    };
  } else {
    cashRow = rowsOf(
      await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'CASH' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS cash,
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'CARD' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS card,
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'CHECK' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS cheque,
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'TRANSFER' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS transfer,
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'WALLET' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS wallet,
        -- مراجعة PR #495: رصيد زين (نفس تعريف cardAccountService: الموقَّع المعتمَد).
        CAST(COALESCE(SUM(CASE WHEN paymentMethod = 'TELECOM' THEN CASE WHEN direction = 'IN' THEN amount ELSE -amount END ELSE 0 END), 0) AS CHAR) AS telecom
      FROM receipts
      WHERE receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL} AND receiptApprovalStatus = 'APPROVED'
        ${bId ? sql`AND branchId = ${bId}` : sql``}
    `),
    )[0] ?? {
      cash: "0",
      card: "0",
      cheque: "0",
      transfer: "0",
      wallet: "0",
      telecom: "0",
    };
  }

  // رصيد محافظ المزوّد أصل نقدي مستقل عن وسيلة دفع العملاء المسماة WALLET أعلاه.
  // لا نستبعد المحافظ المعطلة: التعطيل لا يمحو أصلاً قائماً. وعند اللقطة التاريخية
  // نعيد بناء الرصيد من الحركات المعتمدة بدلاً من قراءة الرصيد الحي.
  const digitalWalletRow = isHistorical
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(
          CASE WHEN dwt.direction = 'IN' THEN dwt.amount ELSE -dwt.amount END
        ), 0) AS CHAR) AS v
        FROM digitalWalletTransactions dwt
        INNER JOIN digitalWallets dw ON dw.id = dwt.walletId
        WHERE dwt.status = 'ACTIVE'
          AND DATE(COALESCE(dwt.approvedAt, dwt.createdAt)) <= ${asOf}
          ${bId ? sql`AND dw.branchId = ${bId}` : sql``}
      `),
      )[0] ?? { v: "0" })
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(dw.currentBalance), 0) AS CHAR) AS v
        FROM digitalWallets dw
        WHERE 1 = 1 ${bId ? sql`AND dw.branchId = ${bId}` : sql``}
      `),
      )[0] ?? { v: "0" });

  // الشراء النقدي لا يمرّ بذمة المورد. يبقى بين إثبات المخزون واعتماد الصرف في حساب
  // تسوية مستقل، وقد ينقلب مديناً عند مرتجع لم يُستردّ نقده بعد.
  const cashPurchaseClearingRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(CASE
        WHEN ae.entryType = 'PAYMENT_OUT'
          THEN -CAST(ae.amount AS DECIMAL(15,2))
        ELSE CAST(ae.amount AS DECIMAL(15,2))
      END), 0) AS CHAR) AS v
      FROM accountingEntries ae
      WHERE ae.purchaseLiabilityAccount = 'CASH_CLEARING'
      ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
      ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
    `),
  )[0] ?? { v: "0" };

  // بضاعة الأمانة (ش٤): تُستبعَد من أصول المخزون — ليست ملك المكتبة (تظهر التزاماً في AP بعد البيع فقط).
  // P1-#1 (تقرير المراجعة ٢٥/٨، مراجعة Codex): الميزانية = المستقرّ في branchStock + الحمل بالطريق.
  // كانت هذه القراءة تستثني in-transit فيَنخفض الأصل زوراً طوال فترة النقل ثمّ يعود عند الاستلام.
  // نفس منطق `readInventoryValuation` — نُبقيه SQL خامّاً هنا كي يحترم فلترَ الفرع/التاريخ نفسه (bId).
  // فلترُ الفرع على in-transit = فرعُ المصدر (البضاعةُ في عهدته حتى تسلَّمها الوجهة، نمطُ قيد «عجز النقل»).
  const historicalInventory = asOf
    ? opts.executor
      ? await readValuationAt(opts.executor as Tx, asOf, bId)
      : await (db as DB).transaction((tx) => readValuationAt(tx, asOf, bId), {
          accessMode: "read only",
          isolationLevel: "repeatable read",
        })
    : null;
  const inv = historicalInventory ? { v: historicalInventory.totalValue } : rowsOf(
    await db.execute(sql`
    SELECT CAST(
      COALESCE(SUM(bs.quantity * pv.costPrice), 0)
      + COALESCE((
          SELECT SUM(
            (stl.quantitySent - COALESCE(stl.quantityReceived, 0))
            * COALESCE(stlbc.componentBaseQuantity, 1)
            * pv2.costPrice
          )
          FROM stockTransfers st
          JOIN stockTransferLines stl ON stl.transferId = st.id
          LEFT JOIN stockTransferLineBundleComponents stlbc ON stlbc.transferLineId = stl.id
          JOIN productVariants pv2 ON pv2.id = COALESCE(stlbc.componentVariantId, stl.variantId)
          JOIN products p2 ON p2.id = pv2.productId
          WHERE st.transferStatus = 'IN_TRANSIT'
            AND p2.isConsignment = false AND p2.isService = false AND p2.isBundle = false
            ${bId ? sql`AND st.fromBranchId = ${bId}` : sql``}
        ), 0)
    AS CHAR) AS v
    FROM branchStock bs
      JOIN productVariants pv ON pv.id = bs.variantId
      JOIN products p ON p.id = pv.productId
    WHERE p.isConsignment = false AND p.isService = false AND p.isBundle = false ${bId ? sql`AND bs.branchId = ${bId}` : sql``}
  `),
  )[0] ?? { v: "0" };

  // FI-02: الأصول بصافي القيمة الدفترية NBV = التكلفة − الإهلاك المتراكم المُرحَّل (postMonthlyDepreciation).
  // #2 (تدقيق التثبيت): استبعاد 'retired' أيضاً — الأصل المشطوب سُجِّلت قيمته الدفترية المتبقّية خسارةً
  // في P&L عند الشطب، فبقاؤه في مجموع الأصول بـNBV يضخّم الأصول ويناقض الخسارة المُعترَف بها.
  const fa = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(purchaseValue - accumulatedDepreciation), 0) AS CHAR) AS v
    FROM fixedAssets WHERE isActive = TRUE AND assetStatus NOT IN ('disposed', 'retired') ${bId ? sql`AND branchId = ${bId}` : sql``}
  `),
  )[0] ?? { v: "0" };

  // FIN-05 (تدقيق ٢٠/٦ — نظير FI-01 لأوامر الشغل): العربون المقبوض على أمر شغل غير مُسلَّم يَرفع النقد
  // (أصل) عند الإنشاء عبر receipt(IN)+PAYMENT_IN، لكنه ليس إيراداً بعد (الخدمة لم تُنجَز) ⇒ بلا التزام
  // مقابل، كانت حقوق الملكية تتضخّم بمقدار العرابين المعلّقة. نحتسب التزام «سُلف العملاء» = مجموع
  // deposit على أوامر الشغل المفتوحة فقط: status IN (RECEIVED, IN_PROGRESS, READY) — أي ليست DELIVERED
  // (عندها يُضمّ العربون لـinvoice.paidAmount ويُعترَف إيراداً عبر قيد SALE) ولا CANCELLED (عندها
  // يُسترَدّ العربون نقداً receipt(OUT) فيخرج من النقد). شرط invoiceId IS NULL حارسٌ مزدوج ضدّ احتساب
  // عربون رُبِط بفاتورة مُسلَّمة (لا ازدواج). نطابق عمود workOrders.deposit الحقيقيّ. عزل الفرع كباقي البنود.
  const wa = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(deposit), 0) AS CHAR) AS v
    FROM workOrders
    WHERE workOrderStatus IN ('RECEIVED', 'IN_PROGRESS', 'READY')
      AND invoiceId IS NULL
      ${bId ? sql`AND branchId = ${bId}` : sql``}
  `),
  )[0] ?? { v: "0" };

  // مراجعة PR #495 (ش٤ — عرابين الطلبات المحفوظة): صافي المحتجَز على مسوّدات **مفتوحة**
  // = Σ(COLLECTION) − Σ(REFUND). المال في الدرج/البطاقة فعلاً (أصلٌ مُحتسَب أعلاه) والخدمة لم
  // تُقدَّم ⇒ التزامُ «سُلفة عميل» تماماً كعربون أمر الشغل (FIN-05). المسوّدة المُثبَّتة تخرج
  // تلقائياً (صار المال `paidAmount` على فاتورتها فالإيراد اعتُرف به)، والملغاة رُدَّ عربونها نقداً.
  // أسماء أعمدة DB الحرفية (mysqlEnum أوّل معامل = اسم العمود): orderPayKind / draftStatus.
  const da = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(CASE WHEN op.orderPayKind = 'COLLECTION' THEN op.amount ELSE -op.amount END), 0) AS CHAR) AS v
    FROM orderPayments op
      JOIN receptionDrafts d ON d.id = op.draftId
    WHERE d.draftStatus = 'OPEN' AND op.orderPayKind IN ('COLLECTION', 'REFUND')
      ${bId ? sql`AND op.branchId = ${bId}` : sql``}
  `),
  )[0] ?? { v: "0" };

  const includeCompanyExchange = !bId && (opts.allowCompanyWideExchange ?? true);
  const ex = includeCompanyExchange
    ? (rowsOf(
        await db.execute(sql`
        SELECT
          CAST(COALESCE(SUM(CASE WHEN net > 0 THEN net ELSE 0 END), 0) AS CHAR) AS d,
          CAST(COALESCE(SUM(CASE WHEN net < 0 THEN -net ELSE 0 END), 0) AS CHAR) AS c
        FROM (
          SELECT (
            balanceIqd + CASE
              WHEN balanceUsd = 0 THEN 0
              WHEN (balanceUsd > 0 AND balanceUsdCarryingIqd > 0)
                OR (balanceUsd < 0 AND balanceUsdCarryingIqd < 0)
                THEN balanceUsdCarryingIqd
              ELSE ROUND(balanceUsd * usdCostRate, 2)
            END
          ) AS net
          FROM exchangeHouses
        ) t
      `),
      )[0] ?? { d: "0", c: "0" })
    : { d: "0", c: "0" };

  const cash = money(cashRow.cash ?? 0);
  const card = money(cashRow.card ?? 0);
  const cheque = money(cashRow.cheque ?? 0);
  const transfer = money(cashRow.transfer ?? 0);
  const wallet = money(cashRow.wallet ?? 0);
  const telecom = money(cashRow.telecom ?? 0); // مراجعة PR #495: رصيد زين المستحقّ (أصل).
  const digitalWalletAsset = money(digitalWalletRow.v ?? 0);
  const arDebit = money(ar.d ?? 0);
  const arCredit = money(ar.c ?? 0);
  const inventory = money(inv.v ?? 0);
  const fixedAssets = money(fa.v ?? 0);
  const apCredit = money(ap.c ?? 0);
  const apDebit = money(ap.d ?? 0);
  const cashPurchaseClearingNet = money(cashPurchaseClearingRow.v ?? 0);
  const cashPurchaseClearingCredit = cashPurchaseClearingNet.gt(0)
    ? cashPurchaseClearingNet
    : money(0);
  const cashPurchaseClearingDebit = cashPurchaseClearingNet.lt(0)
    ? cashPurchaseClearingNet.abs()
    : money(0);
  // FIN-05 + مراجعة PR #495: عرابين أوامر الشغل غير المُسلَّمة **وعرابين المسوّدات المفتوحة**.
  const draftAdvancesRaw = money(da.v ?? 0);
  const draftAdvances = draftAdvancesRaw.gt(0) ? draftAdvancesRaw : money(0); // صافٍ سالب مستحيلٌ بنيوياً (I2) — حزام أمان
  const customerAdvances = money(wa.v ?? 0).add(draftAdvances);
  const exchangeDebit = money(ex.d ?? 0); // أموالنا لدى الصرّافين (أصل).
  const exchangeCredit = money(ex.c ?? 0); // ما نَدين به للصرّافين (خصم).
  // عهدة مناديب التوصيل من الدفتر التشغيلي المؤرَّخ؛ لا snapshot حالي في تقرير تاريخي،
  // ولا تكرار كامل رصيد الجهة المشتركة في كل فرع.
  const dfRow = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(GREATEST(0, x.custodyAmount)), 0) AS CHAR) AS v
    FROM (
      SELECT dle.partyId, dle.consignmentId, COALESCE(SUM(CASE
        WHEN dle.entryType IN ('COD_COLLECTED','SHORTFALL_ASSIGNED') THEN dle.amount
        WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -dle.amount
        ELSE 0 END), 0) AS custodyAmount
      FROM deliveryLedgerEntries dle
      WHERE ${effectiveDeliveryLedgerEntrySql("dle")}
        ${bId ? sql`AND dle.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND DATE(dle.occurredAt) <= ${asOf}` : sql``}
      GROUP BY dle.partyId, dle.consignmentId
    ) x
  `),
  )[0] ?? { v: "0" };
  // مراجعة PR #495 (ازدواج): الجزء المدعوم بعميلٍ مسجَّل من عهدة المناديب محسوبٌ سلفاً في
  // `arDebit` (البيع الآجل رفع `customers.currentBalance` بنفس المبلغ، والتوريد يخفض الاثنين
  // معاً). المتبقّي على الإرساليات الحيّة (DISPATCHED/PARTIAL) لفواتيرَ ذاتِ عميلٍ مسجَّل
  // يُستبعَد من الأصل هنا فلا يُحتسب ديناران لدينارٍ واحد بالطريق.
  // Fulfillment collections and assigned shortfalls clear customer AR at their
  // actual collection writer; remittance is evidence-capped and never credits it again.
  // Charge allocations and actual excess are already outside invoice AR. The
  // charge remittance rows identify their share of released custody; only the
  // remainder reduces the excess pool, capped by the original excess. A shop
  // refund clears the customer liability, never the cash still with the courier.
  const dfDupRow = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(GREATEST(0,
      x.custodyAmount - x.fulfillmentCustody
      - GREATEST(0, x.excessCollected - GREATEST(0, x.custodyReleased - x.fulfillmentRemitted))
    )), 0) AS CHAR) AS v
    FROM (
      SELECT dc.id,
        COALESCE(MAX(excessByConsignment.amount), 0) AS excessCollected,
        COALESCE(MAX(fcpByConsignment.remitted), 0) AS fulfillmentRemitted,
        COALESCE(MAX(fcpByConsignment.custody), 0) AS fulfillmentCustody,
        COALESCE(SUM(CASE
          WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN dle.amount
          ELSE 0 END), 0) AS custodyReleased,
        COALESCE(SUM(CASE
        WHEN dle.entryType IN ('COD_COLLECTED','SHORTFALL_ASSIGNED') THEN dle.amount
        WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -dle.amount
        ELSE 0 END), 0) AS custodyAmount
      FROM deliveryConsignments dc
        JOIN invoices i ON i.id = dc.invoiceId
        LEFT JOIN deliveryLedgerEntries dle ON dle.consignmentId = dc.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
        LEFT JOIN (
          SELECT
            SUBSTRING_INDEX(ae.dedupeKey, ':', 2) AS excessPrefix,
            ae.branchId,
            ae.deliveryPartyId,
            SUM(ae.amount) AS amount
          FROM accountingEntries ae
          WHERE ae.entryType = 'PAYMENT_IN'
            AND ae.dedupeKey LIKE 'FULFILLMENT!_COURIER!_EXCESS:%:%' ESCAPE '!'
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
          GROUP BY excessPrefix, ae.branchId, ae.deliveryPartyId
        ) excessByConsignment
          ON excessByConsignment.excessPrefix = CONCAT('FULFILLMENT_COURIER_EXCESS:', dc.id)
          AND excessByConsignment.branchId = dc.branchId
          AND excessByConsignment.deliveryPartyId = dc.partyId
        LEFT JOIN (
          SELECT
            fcp.consignmentId,
            fcp.branchId,
            SUM(CASE WHEN fcp.kind = 'COURIER_REMITTANCE' THEN fcp.amount ELSE 0 END) AS remitted,
            SUM(CASE
              WHEN fcp.kind = 'COURIER_COLLECTION' THEN fcp.amount
              WHEN fcp.kind = 'COURIER_REMITTANCE' THEN -fcp.amount
              ELSE 0 END) AS custody
          FROM fulfillmentChargePayments fcp
          WHERE fcp.consignmentId IS NOT NULL
            ${asOf ? sql`AND DATE(fcp.createdAt) <= ${asOf}` : sql``}
          GROUP BY fcp.consignmentId, fcp.branchId
        ) fcpByConsignment
          ON fcpByConsignment.consignmentId = dc.id
          AND fcpByConsignment.branchId = dc.branchId
        LEFT JOIN (${settledConsignmentsByDedupeKeySubquerySql(asOf)}) settledByConsignment
          ON settledByConsignment.consignmentId = dc.id
        LEFT JOIN (${settledOnlineCodInvoicesSubquerySql(asOf)}) settledOnlineCod
          ON dc.invoiceId IS NOT NULL
          AND settledOnlineCod.invoiceId = dc.invoiceId
      WHERE i.customerId IS NOT NULL
        AND dc.fulfillmentRequestId IS NULL
        AND settledByConsignment.consignmentId IS NULL
        AND settledOnlineCod.invoiceId IS NULL
        ${bId ? sql`AND dle.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND DATE(dle.occurredAt) <= ${asOf}` : sql``}
      GROUP BY dc.id
    ) x
  `),
  )[0] ?? { v: "0" };
  const deliveryFloatGross = money(dfRow.v ?? 0);
  const deliveryFloatCustomerBackedRaw = money(dfDupRow.v ?? 0);
  // الحدّ الأدنى صفر: العهدة قد تشمل عجزاً/تحصيلاً لطلبات متجرٍ لا يقابله صفٌّ هنا، والطرح
  // لا يصحّ أن ينقلب أصلاً سالباً. نُفصح عن المُستبعَد فعلياً (المقصوص) لا عن الخام.
  const deliveryFloat = deliveryFloatGross
    .sub(deliveryFloatCustomerBackedRaw)
    .gt(0)
    ? deliveryFloatGross.sub(deliveryFloatCustomerBackedRaw)
    : money(0);
  const deliveryFloatCustomerBacked = deliveryFloatGross.sub(deliveryFloat);
  // ١٠/٨ — أمانات أجور التوصيل المعلّقة (خصم): أجرةٌ قُبضت في الدرج أمانةً للمندوب ولم تُصرف
  // له بعد. النقد ضمن أصل «النقد» بلا التزامٍ مقابل ⇒ كانت حقوق الملكية تنتفخ بمقدارها مؤقتاً.
  // = Σ(DELIVERY_FEE_HELD) الموجبة صافياً (القبض + والصرف/الردّ − ⇒ الصافي = المعلّق)، بحدّ
  // أدنى صفر (بياناتٌ قديمة قبل توحيد الإشارة قد تُسوّي سالباً — لا خصم سالب).
  const feeHeldRow = rowsOf(
    await db.execute(sql`
    SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) AS v
    FROM accountingEntries
    WHERE entryType = 'DELIVERY_FEE_HELD'
    ${bId ? sql`AND branchId = ${bId}` : sql``}
    ${asOf ? sql`AND entryDate <= ${asOf}` : sql``}
  `),
  )[0] ?? { v: "0" };
  const feeHeldNet = money(feeHeldRow.v ?? 0);
  const deliveryFeeHeldLiability = feeHeldNet.gt(0) ? feeHeldNet : money(0);
  const feeDueRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(CASE
        WHEN dle.entryType = 'FEE_EARNED' THEN dle.amount
        WHEN dle.entryType IN ('FEE_PAID','FEE_OFFSET','FEE_REFUNDED') THEN -dle.amount
        ELSE 0 END), 0) AS CHAR) AS v
      FROM deliveryLedgerEntries dle
        JOIN deliveryConsignments dc ON dc.id = dle.consignmentId
      WHERE dc.consignmentFeeCollection = 'SHOP'
        AND ${effectiveDeliveryLedgerEntrySql("dle")}
        ${bId ? sql`AND dle.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND DATE(dle.occurredAt) <= ${asOf}` : sql``}
    `),
  )[0] ?? { v: "0" };
  const counterDiffDueRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(CASE
        WHEN ae.dedupeKey LIKE 'DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:%' THEN ae.amount
        WHEN ae.dedupeKey LIKE 'DELIVERY_FEE_PAID:COUNTER_DIFF:%'
          OR ae.dedupeKey LIKE 'DELIVERY_FEE_OFFSET:COUNTER_DIFF:%' THEN -ae.amount
        ELSE 0 END), 0) AS CHAR) AS v
      FROM accountingEntries ae
      WHERE ae.entryType = 'DELIVERY_FEE'
        AND ae.dedupeKey LIKE 'DELIVERY_FEE_%:COUNTER_DIFF:%'
        ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
    `),
  )[0] ?? { v: "0" };
  const rawCounterDiffDue = money(counterDiffDueRow.v ?? 0);
  const counterDiffDueNet = rawCounterDiffDue.gt(0)
    ? rawCounterDiffDue
    : money(0);
  const feeDueNet = money(feeDueRow.v ?? 0).plus(counterDiffDueNet);
  const deliveryFeeDueLiability = feeDueNet.gt(0) ? feeDueNet : money(0);

  // OFF has no persisted journal roles. Reconstruct only the explicit new writer
  // events, never today's charge balances for a historical date. Supplier AP is
  // already in apCredit; only other identified payees belong in the extra row.
  const fulfillmentLiabilityRows = rowsOf(
    await db.execute(sql`
    SELECT fulfillment_event.kind, CAST(COALESCE(SUM(fulfillment_event.delta), 0) AS CHAR) AS balance
    FROM (
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH' AS kind, ae.amount AS delta
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_ACCRUAL:', fc.id)
      WHERE fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PAYEE', ae.cost
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_COST:', fc.id)
      WHERE fc.category <> 'PASS_THROUGH' AND fc.payeeSupplierId IS NULL AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentChargePayments fcp ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_CREDIT:R:', fcp.receiptId) AND fcp.kind = 'REFUND'
      JOIN fulfillmentCharges fc ON fc.id = fcp.chargeId
      WHERE fc.category = 'PASS_THROUGH' AND ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_CREDIT:R:', fcp.receiptId)
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_CANCEL:', fc.id)
      WHERE fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc
        ON fc.id = ${dedupeKeySecondSegmentIdSql("ae")}
        AND ae.dedupeKey LIKE CONCAT('FULFILLMENT_CHARGE_PARTIAL_RETURN:', fc.id, ':%')
      WHERE ae.dedupeKey LIKE 'FULFILLMENT!_CHARGE!_PARTIAL!_RETURN:%' ESCAPE '!'
        AND fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc
        ON fc.id = ${dedupeKeySecondSegmentIdSql("ae")}
        AND ae.dedupeKey LIKE CONCAT('FULFILLMENT_CHARGE_COURIER_CANCEL:', fc.id, ':%')
      WHERE ae.dedupeKey LIKE 'FULFILLMENT!_CHARGE!_COURIER!_CANCEL:%' ESCAPE '!'
        AND fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc
        ON fc.id = ${dedupeKeySecondSegmentIdSql("ae")}
        AND ae.dedupeKey LIKE CONCAT('FULFILLMENT_CHARGE_SHORTFALL_CANCEL:', fc.id, ':%')
      WHERE ae.dedupeKey LIKE 'FULFILLMENT!_CHARGE!_SHORTFALL!_CANCEL:%' ESCAPE '!'
        AND fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'PASS_THROUGH', ae.amount
      FROM accountingEntries ae
      JOIN fulfillmentCharges fc
        ON fc.id = ${dedupeKeySecondSegmentIdSql("ae")}
        AND ae.dedupeKey LIKE CONCAT('FULFILLMENT_CHARGE_STORE_CREDIT:', fc.id, ':%')
      WHERE ae.dedupeKey LIKE 'FULFILLMENT!_CHARGE!_STORE!_CREDIT:%' ESCAPE '!'
        AND fc.category = 'PASS_THROUGH' AND ae.entryType = 'ADJUST'
      UNION ALL
      SELECT ae.branchId, ae.entryDate,
        CASE WHEN fc.category = 'PASS_THROUGH' THEN 'PASS_THROUGH' ELSE 'PAYEE' END,
        -fcp.amount
      FROM accountingEntries ae
      JOIN fulfillmentChargePayments fcp ON fcp.receiptId = ae.receiptId AND fcp.kind = 'PAYEE_PAYMENT'
      JOIN fulfillmentCharges fc ON fc.id = fcp.chargeId
      WHERE ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_PAYEE:R:', fcp.receiptId)
        AND (fc.category = 'PASS_THROUGH' OR fc.payeeSupplierId IS NULL)
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'CUSTOMER_CREDIT',
        ae.amount - COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp
          WHERE fcp.receiptId = ae.receiptId AND fcp.kind = 'COLLECTION'), 0)
      FROM accountingEntries ae WHERE ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COLLECTION:R:%'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'CUSTOMER_CREDIT', -ae.amount
      FROM accountingEntries ae WHERE ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:R:%'
      UNION ALL
      SELECT ae.branchId, ae.entryDate, 'CUSTOMER_CREDIT', ae.amount
      FROM accountingEntries ae WHERE ae.dedupeKey LIKE 'FULFILLMENT_COURIER_EXCESS:%'
    ) fulfillment_event
    WHERE 1 = 1
      ${bId ? sql`AND fulfillment_event.branchId = ${bId}` : sql``}
      ${asOf ? sql`AND fulfillment_event.entryDate <= ${asOf}` : sql``}
    GROUP BY fulfillment_event.kind
  `),
  ) as Array<{ kind: string; balance: string }>;
  const fulfillmentLiabilityByKind = new Map(
    fulfillmentLiabilityRows.map((row) => [row.kind, money(row.balance)]),
  );
  const fulfillmentPassThroughLiability =
    fulfillmentLiabilityByKind.get("PASS_THROUGH") ?? money(0);
  // Prefer the immutable posting intent. In legacy/OFF mode postEntry intentionally
  // omits that evidence, so reconstruct only the writer events whose persisted
  // revenue fields prove whether the amount was deferred. Never infer from today's
  // charge status: that would rewrite historical/as-of reports after completion.
  const deferredRevenueRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(deferred_event.delta), 0) AS CHAR) AS balance
      FROM (
        SELECT ae.branchId, ae.entryDate,
          intent_line.credit - intent_line.debit AS delta
        FROM accountingEntries ae
        JOIN JSON_TABLE(
          ae.postingIntentJson,
          '$.lines[*]' COLUMNS (
            role_name VARCHAR(64) PATH '$.role',
            debit DECIMAL(15,2) PATH '$.debit',
            credit DECIMAL(15,2) PATH '$.credit'
          )
        ) AS intent_line
        WHERE ae.postingIntentJson IS NOT NULL
          AND intent_line.role_name = 'DEFERRED_REVENUE'
          ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}

        UNION ALL

        SELECT ae.branchId, ae.entryDate, ae.amount
        FROM accountingEntries ae
        JOIN fulfillmentCharges fc
          ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_ACCRUAL:', fc.id)
        WHERE ae.postingIntentJson IS NULL
          AND fc.category IN ('SERVICE', 'OUTSOURCED')
          AND ae.revenue = 0

        UNION ALL

        SELECT ae.branchId, ae.entryDate, -ae.amount
        FROM accountingEntries ae
        JOIN fulfillmentCharges fc
          ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_RECOGNITION:', fc.id)
        WHERE ae.postingIntentJson IS NULL
          AND fc.category IN ('SERVICE', 'OUTSOURCED')

        UNION ALL

        SELECT ae.branchId, ae.entryDate, ae.amount
        FROM accountingEntries ae
        JOIN fulfillmentChargePayments fcp
          ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_CREDIT:R:', fcp.receiptId)
          AND fcp.kind = 'REFUND'
        JOIN fulfillmentCharges fc ON fc.id = fcp.chargeId
        WHERE ae.postingIntentJson IS NULL
          AND fc.category IN ('SERVICE', 'OUTSOURCED')
          AND ae.revenue = 0

        UNION ALL

        SELECT ae.branchId, ae.entryDate, ae.amount
        FROM accountingEntries ae
        JOIN fulfillmentCharges fc
          ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_CANCEL:', fc.id)
        WHERE ae.postingIntentJson IS NULL
          AND fc.category IN ('SERVICE', 'OUTSOURCED')
          AND ae.entryType = 'ADJUST'
          AND ae.revenue = 0
      ) deferred_event
      WHERE 1 = 1
        ${bId ? sql`AND deferred_event.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND deferred_event.entryDate <= ${asOf}` : sql``}
    `),
  )[0] as { balance?: string } | undefined;
  const deferredRevenueNet = money(deferredRevenueRow?.balance ?? 0);
  const fulfillmentDeferredRevenue = deferredRevenueNet.gt(0)
    ? deferredRevenueNet
    : money(0);
  const fulfillmentPayeeLiability =
    fulfillmentLiabilityByKind.get("PAYEE") ?? money(0);
  const fulfillmentCustomerCredit =
    fulfillmentLiabilityByKind.get("CUSTOMER_CREDIT") ?? money(0);

  // خصوم الرواتب: من أدوار دورة اليومية في ACTIVE/SHADOW (الرصيد الطبيعي = الدائن − المدين)،
  // ومن remainingAmount في دفتر الالتزامات التشغيلي عند OFF حيث لا توجد يومية أصلاً.
  // اعتماد المسيّر يدائن الأدوار، والدفع/التحويل يدينها، وإعادة الدفع تدائنها مجدداً؛ لذلك تعكس
  // اللقطة التسديد الجزئي والعكس بلا استنتاج من حالة المسيّر. ربط الدورة الحالية يمنع خلط دورات SHADOW.
  const payrollMode = rowsOf(
    await db.execute(sql`
    SELECT
      des.mode AS mode,
      des.shadowCycleId AS cycleId,
      COALESCE(
        (SELECT DATE_FORMAT(MIN(je_open.entryDate), '%Y-%m-%d')
         FROM journalEntries je_open
         WHERE je_open.cycleId = des.shadowCycleId
           AND je_open.postingProfile = 'SHADOW_OPENING_V1'),
        DATE_FORMAT(des.shadowStartedAt, '%Y-%m-%d')
      ) AS cycleOpeningDate
    FROM doubleEntrySettings des
    WHERE des.id = 1
    LIMIT 1
  `),
  )[0] as
    | {
        mode?: string;
        cycleId?: string | null;
        cycleOpeningDate?: string | null;
      }
    | undefined;
  const usePayrollCycleJournal = Boolean(
    payrollMode?.cycleId &&
      (payrollMode.mode === "ACTIVE" || payrollMode.mode === "SHADOW") &&
      (!asOf ||
        !payrollMode.cycleOpeningDate ||
        asOf >= payrollMode.cycleOpeningDate),
  );
  const payrollLiabilityRows = usePayrollCycleJournal
      ? (rowsOf(
          await db.execute(sql`
        SELECT
          jl.role AS role,
          CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role IN (
            'ACCRUED_SALARY', 'PAYROLL_TAX_PAYABLE',
            'SOCIAL_SECURITY_PAYABLE', 'EOS_PROVISION'
          )
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
        GROUP BY jl.role
      `),
        ) as Array<{ role: string; balance: string }>)
      : asOf
        ? (rowsOf(
            await db.execute(sql`
          SELECT historical.role, CAST(COALESCE(SUM(historical.balance), 0) AS CHAR) AS balance
          FROM (
            SELECT
              CASE po.payrollObligationKind
                WHEN 'SALARY_NET' THEN 'ACCRUED_SALARY'
                WHEN 'INCOME_TAX' THEN 'PAYROLL_TAX_PAYABLE'
                WHEN 'SOCIAL_SECURITY' THEN 'SOCIAL_SECURITY_PAYABLE'
                ELSE 'EOS_PROVISION'
              END AS role,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM payrollAccountingEvents reversal
                  WHERE reversal.payrollAccountingEventKind IN ('ACCRUAL_REVERSAL', 'EOS_SETTLEMENT_REVERSAL')
                    AND DATE(reversal.occurredAt) <= ${asOf}
                    AND (
                      (
                        po.runId IS NOT NULL
                        AND reversal.runId = po.runId
                        AND reversal.revisionNo = po.revisionNo
                        AND (
                          (reversal.obligationId IS NOT NULL AND reversal.obligationId = po.id)
                          OR (
                            reversal.obligationId IS NULL
                            AND (
                              (po.itemId IS NOT NULL AND reversal.sourceKey = CONCAT('PAYROLL:ACCRUAL-REV:', po.runId, ':', po.revisionNo, ':', po.itemId))
                              OR (reversal.sourceKey NOT LIKE CONCAT('PAYROLL:ACCRUAL-REV:', po.runId, ':', po.revisionNo, ':%'))
                            )
                            AND (po.payrollObligationKind <> 'SALARY_NET' OR po.payrollObligationStatus <> 'SETTLED')
                          )
                        )
                      )
                      OR (po.terminationId IS NOT NULL AND reversal.terminationId = po.terminationId)
                    )
                ) THEN 0
                ELSE po.originalAmount - COALESCE((
                  SELECT SUM(CASE
                    WHEN allocation.payrollAllocationDirection = 'APPLY' THEN allocation.amount
                    ELSE -allocation.amount
                  END)
                  FROM payrollObligationAllocations allocation
                  WHERE allocation.obligationId = po.id
                    AND DATE(allocation.occurredAt) <= ${asOf}
                ), 0)
              END AS balance
            FROM payrollObligations po
            WHERE COALESCE(po.dueDate, DATE(po.createdAt)) <= ${asOf}
              ${bId ? sql`AND po.branchIdSnapshot = ${bId}` : sql``}
          ) historical
          WHERE historical.balance <> 0
          GROUP BY historical.role
        `),
          ) as Array<{ role: string; balance: string }>)
        : (rowsOf(
            await db.execute(sql`
          SELECT
            CASE payrollObligationKind
              WHEN 'SALARY_NET' THEN 'ACCRUED_SALARY'
              WHEN 'INCOME_TAX' THEN 'PAYROLL_TAX_PAYABLE'
              WHEN 'SOCIAL_SECURITY' THEN 'SOCIAL_SECURITY_PAYABLE'
              ELSE 'EOS_PROVISION'
            END AS role,
            CAST(COALESCE(SUM(remainingAmount), 0) AS CHAR) AS balance
          FROM payrollObligations
          WHERE payrollObligationStatus IN ('OPEN', 'PARTIAL')
            ${bId ? sql`AND branchIdSnapshot = ${bId}` : sql``}
          GROUP BY payrollObligationKind
        `),
          ) as Array<{ role: string; balance: string }>);
  const payrollLiabilityByRole = new Map(
    payrollLiabilityRows.map((row) => [
      String(row.role),
      money(row.balance ?? 0),
    ]),
  );
  const accruedSalaryLiability =
    payrollLiabilityByRole.get("ACCRUED_SALARY") ?? money(0);
  const payrollTaxPayable =
    payrollLiabilityByRole.get("PAYROLL_TAX_PAYABLE") ?? money(0);
  const socialSecurityPayable =
    payrollLiabilityByRole.get("SOCIAL_SECURITY_PAYABLE") ?? money(0);
  const eosProvision = payrollLiabilityByRole.get("EOS_PROVISION") ?? money(0);
  const employeeAdvanceCycleId = usePayrollCycleJournal
    ? (payrollMode?.cycleId ?? null)
    : null;
  const employeeAdvanceRow =
    employeeAdvanceCycleId
      ? (rowsOf(
          await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${employeeAdvanceCycleId}
          AND jl.role = 'EMPLOYEE_ADVANCES'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
        )[0] as { balance?: string } | undefined)
      : asOf
        ? (rowsOf(
            await db.execute(sql`
          SELECT CAST(COALESCE(SUM(
            CASE
              WHEN (
                (ea.cancelledAt IS NOT NULL AND ea.advanceStatus = 'CANCELLED' AND DATE(ea.cancelledAt) <= ${asOf})
                OR (ea.cancelledAt IS NULL AND ea.advanceStatus = 'CANCELLED' AND DATE(ea.updatedAt) <= ${asOf})
              ) THEN 0
              ELSE ea.amount
            - COALESCE((
                SELECT SUM(CASE WHEN aset.advanceSettlementDirection = 'APPLY' OR aset.advanceSettlementDirection = 'CARRYOVER_OUT' THEN aset.amount ELSE -aset.amount END)
                FROM advanceSettlements aset
                WHERE aset.advanceId = ea.id
                  AND DATE(aset.occurredAt) <= ${asOf}
              ), 0)
            - COALESCE((
                SELECT SUM(CASE WHEN taa.terminationAdvanceDirection = 'APPLY' THEN taa.amount ELSE -taa.amount END)
                FROM terminationAdvanceAllocations taa
                WHERE taa.advanceId = ea.id
                  AND DATE(taa.occurredAt) <= ${asOf}
              ), 0)
            - COALESCE((
                SELECT SUM(CASE WHEN ara.advanceRepaymentAllocationDirection = 'APPLY' THEN ara.amount ELSE -ara.amount END)
                FROM employeeAdvanceRepaymentAllocations ara
                WHERE ara.advanceId = ea.id
                  AND DATE(ara.occurredAt) <= ${asOf}
              ), 0)
            END
          ), 0) AS CHAR) AS balance
          FROM employeeAdvances ea
          WHERE DATE(ea.grantedAt) <= ${asOf}
            ${bId ? sql`AND ea.branchId = ${bId}` : sql``}
        `),
          )[0] as { balance?: string } | undefined)
        : (rowsOf(
            await db.execute(sql`
          SELECT CAST(COALESCE(SUM(remaining), 0) AS CHAR) AS balance
          FROM employeeAdvances
          WHERE advanceStatus = 'ACTIVE'
            ${bId ? sql`AND branchId = ${bId}` : sql``}
        `),
          )[0] as { balance?: string } | undefined);
  // OWNER_ATTESTATION does not invent a cash/payroll event date. It restates the
  // receivable from the first day of priorToPeriod onward; dates before that
  // boundary remain reconstructed only from the genuinely dated allocation books.
  // REVERSE removes the same restatement from the same boundary, not from createdAt.
  const historicalAdvanceRestatementRow =
    asOf && !employeeAdvanceCycleId
      ? (rowsOf(
          await db.execute(sql`
        SELECT CAST(COALESCE(SUM(
          CASE
            WHEN ahr.historicalAdvanceRecoveryDirection = 'APPLY' THEN ahr.amount
            ELSE -ahr.amount
          END
        ), 0) AS CHAR) AS netRecovery
        FROM employeeAdvanceHistoricalRecoveries ahr
        WHERE CONCAT(ahr.priorToPeriod, '-01') <= ${asOf}
          ${bId ? sql`AND ahr.branchId = ${bId}` : sql``}
      `),
        )[0] as { netRecovery?: string } | undefined)
      : undefined;
  const employeeAdvanceReceivable = money(employeeAdvanceRow?.balance ?? 0).sub(
    historicalAdvanceRestatementRow?.netRecovery ?? 0,
  );
  const interbranchRow = usePayrollCycleJournal
      ? (rowsOf(
          await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'INTERBRANCH_CLEARING'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
        )[0] as { balance?: string } | undefined)
      : bId
        ? (rowsOf(
            await db.execute(sql`
          SELECT CAST(COALESCE(SUM(CASE
            WHEN ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_IN:%'
              OR ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_IN:%'
              OR ae.dedupeKey LIKE 'PAYROLL:IB-SAL-IN:%' THEN ae.amount
            WHEN ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_OUT:%'
              OR ae.dedupeKey LIKE 'PAYROLL:IB-SAL-OUT:%' THEN -ae.amount
            ELSE 0
          END), 0) AS CHAR) AS balance
          FROM accountingEntries ae
          WHERE (
            ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_IN:%'
            OR ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_OUT:%'
            OR ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_IN:%'
            OR ae.dedupeKey LIKE 'PAYROLL:IB-SAL-IN:%'
            OR ae.dedupeKey LIKE 'PAYROLL:IB-SAL-OUT:%'
          )
            AND ae.branchId = ${bId}
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
        `),
          )[0] as { balance?: string } | undefined)
        : undefined;
  const interbranchNet = money(interbranchRow?.balance ?? 0);
  const dueFromBranches = interbranchNet.gt(0) ? interbranchNet : money(0);
  const dueToBranches = interbranchNet.lt(0) ? interbranchNet.abs() : money(0);

  // التزامات الزكاة والصدقة المستحقة غير المصروفة بعد (موحدة المصدر مع لوحة الزكاة والصدقة عبر فهرس اليومية / uq_entry_dedupe)
  const {
    sadaqahPayable,
    sadaqahPrepaidAsset,
    zakatPayable,
  } = await readCharityLiabilityBalances(db, {
    branchId: bId,
    asOf,
    modeOverride: usePayrollCycleJournal
      ? (payrollMode ?? null)
      : { mode: "OFF", cycleId: null },
  });

  // خزينة العملة الأجنبية النقدية (FOREIGN_CASH_USD) مقومة بالدينار الدفتري
  const foreignCashUsdRow = usePayrollCycleJournal
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'FOREIGN_CASH_USD'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined)
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(CASE
          WHEN et.exchangeTxnType IN ('FX_BUY', 'WITHDRAW') THEN et.iqdAmount
          WHEN et.exchangeTxnType = 'DEPOSIT' THEN -et.iqdAmount
          ELSE 0
        END), 0) AS CHAR) AS balance
        FROM exchangeTransactions et
        WHERE et.exchangeTxnCurrency = 'USD'
          AND et.branchId IS NOT NULL
          AND et.exchangeTxnType IN ('FX_BUY', 'WITHDRAW', 'DEPOSIT')
          ${bId ? sql`AND et.branchId = ${bId}` : sql``}
          AND (
            ${
              asOf
                ? sql`et.exchangeTxnStatus IN ('ACTIVE', 'REVERSED')
                  AND COALESCE(et.executedAt, et.createdAt) < DATE_ADD(${asOf}, INTERVAL 1 DAY)
                  AND (
                    et.exchangeTxnStatus = 'ACTIVE'
                    OR EXISTS (
                      SELECT 1 FROM accountingEntries rev
                      WHERE rev.exchangeHouseId = et.exchangeHouseId
                        AND rev.dedupeKey LIKE CONCAT('EXREV:%:', et.txnNumber)
                        AND rev.entryDate > ${asOf}
                    )
                  )`
                : sql`et.exchangeTxnStatus = 'ACTIVE'`
            }
          )
      `),
      )[0] as { balance?: string } | undefined);
  const foreignCashUsdNet = money(foreignCashUsdRow?.balance ?? 0);
  const foreignCashUsdAsset = foreignCashUsdNet.gt(0)
    ? foreignCashUsdNet
    : money(0);

  // النقد بالطريق الفعلي (CASH_IN_TRANSIT) للتحويلات النقدية المادية غير الملغاة قبل الاعتماد
  const cashInTransitRow = usePayrollCycleJournal
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'CASH_IN_TRANSIT'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined)
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(t.amount), 0) AS CHAR) AS balance
        FROM cashTransfers t
        LEFT JOIN receipts sent ON sent.id = t.sentReceiptId
        WHERE (
            t.sentReceiptId IS NULL
            OR (
              sent.id IS NOT NULL
              AND sent.cashBucket = 'TREASURY'
              AND sent.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
              AND sent.receiptApprovalStatus = 'APPROVED'
            )
          )
          ${
            asOf
              ? sql`AND DATE(COALESCE(sent.cashEventAt, t.sentAt)) <= ${asOf}
                    AND (t.receivedAt IS NULL OR DATE(t.receivedAt) > ${asOf})
                    AND (t.cancelledAt IS NULL OR DATE(t.cancelledAt) > ${asOf})
                    AND (t.cashTransferStatus <> 'CANCELLED' OR (t.cancelledAt IS NOT NULL AND DATE(t.cancelledAt) > ${asOf}))`
              : sql`AND t.cashTransferStatus = 'IN_TRANSIT'`
          }
          ${bId ? sql`AND t.fromBranchId = ${bId}` : sql``}
      `),
      )[0] as { balance?: string } | undefined);
  const cashInTransitNet = money(cashInTransitRow?.balance ?? 0);
  const cashInTransit = cashInTransitNet.gt(0) ? cashInTransitNet : money(0);

  // تكلفة أوامر الشغل قيد التنفيذ المسجلة بالدفتر (WORK_IN_PROGRESS)
  const wipRow = usePayrollCycleJournal
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'WORK_IN_PROGRESS'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined)
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(wip_event.delta), 0) AS CHAR) AS balance
        FROM (
          SELECT ae.branchId AS branchId, ae.entryDate AS entryDate,
            intent_line.debit - intent_line.credit AS delta
          FROM accountingEntries ae
          JOIN JSON_TABLE(
            ae.postingIntentJson,
            '$.lines[*]' COLUMNS (
              role_name VARCHAR(64) PATH '$.role',
              debit DECIMAL(15,2) PATH '$.debit',
              credit DECIMAL(15,2) PATH '$.credit'
            )
          ) AS intent_line
          WHERE ae.postingIntentJson IS NOT NULL
            AND intent_line.role_name = 'WORK_IN_PROGRESS'
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}

          UNION ALL

          SELECT ae.branchId AS branchId, ae.entryDate AS entryDate,
            CASE
              WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'WO-WIP-CONSUME:%' THEN ae.amount
              WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey IS NULL AND ae.notes LIKE 'تعديل مواد أمر الشغل % — فرق تحويل إلى إنتاج تحت التشغيل%' THEN ae.amount
              WHEN ae.entryType = 'ADJUST' AND (
                ae.dedupeKey LIKE 'WO-WIP-CANCEL:%'
                OR ae.dedupeKey LIKE 'WO-WIP-WASTE:%'
                OR ae.dedupeKey LIKE 'WO-REVERSE-RESTOCK:%'
                OR ae.dedupeKey LIKE 'WO-REVERSE-WASTE:%'
              ) THEN -ae.amount
              WHEN ae.entryType = 'SALE' AND (
                ae.notes LIKE 'تكلفة أمر الشغل التحليلية=%'
                OR (ae.invoiceId IS NOT NULL AND EXISTS (SELECT 1 FROM workOrders wo WHERE wo.invoiceId = ae.invoiceId))
              ) THEN -ae.cost
              WHEN ae.entryType = 'RETURN' AND ae.dedupeKey LIKE 'WO-REVERSE:%' THEN -ae.cost
              WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'WO-RETRO-COGS:%' THEN -ae.cost
              ELSE 0
            END AS delta
          FROM accountingEntries ae
          WHERE ae.postingIntentJson IS NULL
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
        ) wip_event
      `),
      )[0] as { balance?: string } | undefined);
  const wipNet = money(wipRow?.balance ?? 0);
  const workInProgress = wipNet.gt(0) ? wipNet : money(0);

  // بضاعة مستلمة غير مفوترة (GRNI صافي الرصيد الدائن)
  const grniRow = usePayrollCycleJournal
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'GRNI'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined)
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(grni_event.delta), 0) AS CHAR) AS balance
        FROM (
          SELECT ae.branchId AS branchId, ae.entryDate AS entryDate,
            intent_line.credit - intent_line.debit AS delta
          FROM accountingEntries ae
          JOIN JSON_TABLE(
            ae.postingIntentJson,
            '$.lines[*]' COLUMNS (
              role_name VARCHAR(64) PATH '$.role',
              debit DECIMAL(15,2) PATH '$.debit',
              credit DECIMAL(15,2) PATH '$.credit'
            )
          ) AS intent_line
          WHERE ae.postingIntentJson IS NOT NULL
            AND intent_line.role_name = 'GRNI'
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}

          UNION ALL

          SELECT ae.branchId AS branchId, ae.entryDate AS entryDate,
            CASE
              WHEN ae.dedupeKey LIKE 'GRNI:RECEIPT:%' THEN ae.amount
              WHEN ae.dedupeKey LIKE 'GRNI:RECEIPT_REVERSAL:%' THEN -ae.amount
              WHEN ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE:%' THEN -ae.cost
              WHEN ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE_REVERSAL:%' THEN ae.cost
              ELSE 0
            END AS delta
          FROM accountingEntries ae
          WHERE ae.postingIntentJson IS NULL
            AND ae.entryType = 'ADJUST'
            AND ae.dedupeKey LIKE 'GRNI:%'
            ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
            ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
        ) grni_event
      `),
      )[0] as { balance?: string } | undefined);
  const grniNet = money(grniRow?.balance ?? 0);
  const grniLiability = grniNet.gt(0) ? grniNet : money(0);

  // المصاريف والأصول المستحقة غير المسددة (ACCRUED_EXPENSES، مع استثناء متعهدي fulfillment المحسوبين في fulfillmentPayeeLiability
  // وعدم جمع قيد SHADOW_OPENING_V1 الإجمالي الذي يدمج مستحقات fulfillment الافتتاحية معها)
  const accruedExpensesRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(accrued_event.delta), 0) AS CHAR) AS balance
      FROM (
        SELECT ae.branchId AS branchId, ae.entryDate AS entryDate,
          intent_line.credit - intent_line.debit AS delta
        FROM accountingEntries ae
        JOIN JSON_TABLE(
          ae.postingIntentJson,
          '$.lines[*]' COLUMNS (
            role_name VARCHAR(64) PATH '$.role',
            debit DECIMAL(15,2) PATH '$.debit',
            credit DECIMAL(15,2) PATH '$.credit'
          )
        ) AS intent_line
        WHERE ae.postingIntentJson IS NOT NULL
          AND intent_line.role_name = 'ACCRUED_EXPENSES'
          AND (
            ae.dedupeKey IS NULL
            OR (
              ae.dedupeKey NOT LIKE 'FULFILLMENT_CHARGE_COST:%'
              AND ae.dedupeKey NOT LIKE 'FULFILLMENT_CHARGE_PAYEE:R:%'
            )
          )
          ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}

        UNION ALL

        SELECT ao.branchId AS branchId,
          COALESCE(ae.entryDate, DATE(aoe.createdAt)) AS entryDate,
          CASE
            WHEN aoe.eventType IN ('RECOGNIZED', 'SETTLEMENT_REVERSED') THEN aoe.amount
            WHEN aoe.eventType IN ('PAYMENT_SETTLED', 'RECOGNITION_REVERSED') THEN -aoe.amount
            ELSE 0
          END AS delta
        FROM accrualObligationEvents aoe
        INNER JOIN accrualObligations ao ON ao.id = aoe.obligationId
        LEFT JOIN accountingEntries ae ON ae.id = aoe.accountingEntryId
        WHERE ao.kind <> 'ASSET_ACQUISITION_SUPPLIER'
          AND (ae.id IS NULL OR ae.postingIntentJson IS NULL)
          ${bId ? sql`AND ao.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND COALESCE(ae.entryDate, DATE(aoe.createdAt)) <= ${asOf}` : sql``}

        UNION ALL

        SELECT ae.branchId AS branchId, ae.entryDate AS entryDate, ae.amount AS delta
        FROM accountingEntries ae
        WHERE ae.postingIntentJson IS NULL
          AND ae.entryType = 'ADJUST'
          AND (
            ae.dedupeKey LIKE 'PURCHASE_CHARGE_POST:%'
            OR ae.dedupeKey LIKE 'PURCHASE_CHARGE_REVERSAL:%'
          )
          ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}

        ${
          usePayrollCycleJournal
            ? sql`UNION ALL
        SELECT COALESCE(jl.branchId, je.branchId) AS branchId,
          je.entryDate AS entryDate,
          jl.credit - jl.debit AS delta
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND je.postingProfile = 'MANUAL_JOURNAL'
          AND jl.role = 'ACCRUED_EXPENSES'
          ${bId ? sql`AND COALESCE(jl.branchId, je.branchId) = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}`
            : sql``
        }
      ) accrued_event
    `),
  )[0] as { balance?: string } | undefined;
  const accruedExpensesNet = money(accruedExpensesRow?.balance ?? 0);
  const accruedExpensesLiability = accruedExpensesNet.gt(0)
    ? accruedExpensesNet
    : money(0);

  // ضرائب المبيعات المستحقة (TAX_PAYABLE)
  const taxPayableRow = usePayrollCycleJournal
    ? (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS balance
        FROM journalLines jl
        INNER JOIN journalEntries je ON je.id = jl.journalId
        WHERE je.status = 'POSTED'
          AND je.cycleId = ${payrollMode!.cycleId!}
          AND jl.role = 'TAX_PAYABLE'
          ${bId ? sql`AND je.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined)
    : (rowsOf(
        await db.execute(sql`
        SELECT CAST(COALESCE(SUM(CASE
          WHEN ae.entryType = 'SALE' THEN ae.taxAmount
          WHEN ae.entryType = 'RETURN' AND ae.supplierId IS NULL THEN ae.taxAmount
          WHEN ae.entryType = 'PURCHASE' THEN -ae.taxAmount
          WHEN ae.entryType = 'RETURN' AND ae.supplierId IS NOT NULL THEN -ae.taxAmount
          WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE:%' THEN -ae.taxAmount
          WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE_REVERSAL:%' THEN -ae.taxAmount
          ELSE 0
        END), 0) AS CHAR) AS balance
        FROM accountingEntries ae
        WHERE ae.taxAmount <> 0
          ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
          ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
      `),
      )[0] as { balance?: string } | undefined);
  const taxPayableNet = money(taxPayableRow?.balance ?? 0);
  const taxPayable = taxPayableNet.gt(0) ? taxPayableNet : money(0);

  // أمانات فوائض الورديات والخزينة غير المسواة (SHIFT_VARIANCE_SURPLUS / OTHER_LIABILITY)
  const varianceSurplusRow = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(surplus_event.delta), 0) AS CHAR) AS balance
      FROM (
        SELECT ae.branchId AS branchId, ae.entryDate AS entryDate, ae.amount AS delta
        FROM accountingEntries ae
        WHERE ae.entryType = 'PAYMENT_IN'
          AND ae.dedupeKey LIKE 'SHIFT_VARIANCE_SURPLUS:%'

        UNION ALL

        SELECT cvc.branchId AS branchId,
          COALESCE(ae.entryDate, DATE(cve.createdAt)) AS entryDate,
          COALESCE(cve.resolvedVariance, cvc.variance) AS delta
        FROM cashVarianceCaseEvents cve
        INNER JOIN cashVarianceCases cvc ON cvc.id = cve.caseId
        LEFT JOIN accountingEntries ae ON ae.id = cve.accountingEntryId
        WHERE cve.cashVarianceEventType = 'APPROVED'
          AND cve.cashVarianceCounterAccountRole = 'OTHER_LIABILITY'

        UNION ALL

        SELECT r_cov.branchId AS branchId,
          DATE(COALESCE(ds.completedAt, ds.createdAt)) AS entryDate,
          -ds.capturedAmount AS delta
        FROM digitalIntentSettlements ds
        INNER JOIN receipts r_cov ON r_cov.id = ds.collectionReceiptId
        WHERE ds.settlementStatus = 'COMPLETED'
          AND (r_cov.referenceNumber LIKE 'SV-%' OR r_cov.referenceNumber LIKE 'CV-%')

        UNION ALL

        SELECT ae.branchId AS branchId, ae.entryDate AS entryDate, -ae.amount AS delta
        FROM accountingEntries ae
        WHERE ae.dedupeKey LIKE 'VARIANCE_SURPLUS_SETTLE:%'
      ) surplus_event
      WHERE 1 = 1
        ${bId ? sql`AND surplus_event.branchId = ${bId}` : sql``}
        ${asOf ? sql`AND surplus_event.entryDate <= ${asOf}` : sql``}
    `),
  )[0] as { balance?: string } | undefined;
  const varianceSurplusNet = money(varianceSurplusRow?.balance ?? 0);
  const shiftVarianceSurplusLiability = varianceSurplusNet.gt(0)
    ? varianceSurplusNet
    : money(0);

  // الأصول = نقد + مدينون + سُلف للموردين (ذمة لنا) + مخزون + أصول ثابتة + رصيدنا لدى الصرّافين
  //          + عهدة مناديب التوصيل (مالُ فواتيرَ بالطريق) + خزينة الدولار + النقد بالطريق + WIP.
  const totalAssets = cash
    .add(card)
    .add(cheque)
    .add(transfer)
    .add(wallet)
    .add(telecom)
    .add(digitalWalletAsset)
    .add(arDebit)
    .add(apDebit)
    .add(cashPurchaseClearingDebit)
    .add(inventory)
    .add(workInProgress)
    .add(fixedAssets)
    .add(exchangeDebit)
    .add(foreignCashUsdAsset)
    .add(cashInTransit)
    .add(deliveryFloat)
    .add(employeeAdvanceReceivable)
    .add(sadaqahPrepaidAsset)
    .add(dueFromBranches);
  // الخصوم = دائنون + سُلف العملاء على الذمم + عرابين أوامر الشغل (FIN-05) + ما نَدين به للصرّافين
  //          + أمانات أجور توصيل معلّقة + GRNI + المصاريف المستحقة + ضريبة المبيعات + فوائض النقد المعلّقة.
  const totalLiabilities = apCredit
    .add(cashPurchaseClearingCredit)
    .add(grniLiability)
    .add(accruedExpensesLiability)
    .add(taxPayable)
    .add(shiftVarianceSurplusLiability)
    .add(arCredit)
    .add(customerAdvances)
    .add(exchangeCredit)
    .add(deliveryFeeHeldLiability)
    .add(deliveryFeeDueLiability)
    .add(fulfillmentPassThroughLiability)
    .add(fulfillmentDeferredRevenue)
    .add(fulfillmentPayeeLiability)
    .add(fulfillmentCustomerCredit)
    .add(accruedSalaryLiability)
    .add(payrollTaxPayable)
    .add(socialSecurityPayable)
    .add(eosProvision)
    .add(sadaqahPayable)
    .add(zakatPayable)
    .add(dueToBranches);
  const equity = totalAssets.sub(totalLiabilities);

  // FI-02: حارس انحراف مرئي (قراءة فقط). الأرقام أعلاه تبقى من currentBalance؛ هذه إشارةٌ فقط.
  // verify=true افتراضياً؛ يَستطيع المستدعي تعطيلها للأداء (verify:false) فتُعتبر متّسقة بلا فحص.
  // asOf (لقطة تاريخية): reconcile* يقارنان الدفتر بالرصيد الحيّ **الآن** فقط — لا معنى لتشغيلهما على
  // لقطةٍ ماضية (سيُبلّغان بانحرافٍ زائف دائماً لأن الحيّ يشمل حركات بعد asOf). نُعطَّل الفحص حينها.
  const verify = !isHistorical && !bId && (opts.verify ?? true);
  let arDrift: { length: number } = { length: 0 };
  let apDrift: { length: number } = { length: 0 };
  if (verify) {
    arDrift = await reconcileCustomerBalances();
    apDrift = await reconcileSupplierBalances();
  }

  const historicalNote = isHistorical
    ? `النقد ورصيد زين والذمم وعهدة التوصيل وأجورها والتزامات الأجور المصنفة وفائض قبض العميل مبنيّة من دفاتر مؤرخة حتى هذا التاريخ. ${historicalInventory?.source === "SNAPSHOT" ? "المخزون من لقطة الإقفال الرسمية المطابقة للتاريخ والفرع." : "المخزون تقديري من الحالة الحالية لعدم وجود لقطة إقفال للتاريخ المطلوب."} الأصول الثابتة وعرابين أوامر الشغل والطلبات المحفوظة ورصيد الصيرفة تبقى بقيمتها الحالية.${payrollMode?.cycleId ? " خصوم الرواتب وسلف الموظفين مبنيّة من اليومية حتى تاريخ اللقطة." : " وفي وضع OFF تُعاد خصوم الرواتب وسلف الموظفين تاريخياً من أصل دفاترها وتخصيصات السداد/الاسترداد وعكوسها المؤرخة حتى اللقطة."}`
    : null;
  const interbranchNote =
    bId && !payrollMode?.cycleId
      ? "مقاصة الفروع لا تُقاس في وضع OFF لغياب يومية مزدوجة؛ فعّل SHADOW/ACTIVE قبل الاعتماد على مركز الفرع، بينما تظل قائمة الشركة المجمعة غير متأثرة بالمقاصة الداخلية."
      : null;

  return {
    cash: toDbMoney(cash),
    card: toDbMoney(card),
    check: toDbMoney(cheque),
    transfer: toDbMoney(transfer),
    wallet: toDbMoney(wallet),
    telecom: toDbMoney(telecom),
    digitalWalletAsset: toDbMoney(digitalWalletAsset),
    arDebit: toDbMoney(arDebit),
    arCredit: toDbMoney(arCredit),
    inventory: toDbMoney(inventory),
    inventoryValuation: {
      source: historicalInventory?.source ?? "LIVE",
      cutoffDate: asOf ?? null,
      value: toDbMoney(inventory),
      branchId: bId ?? null,
      capturedAt: historicalInventory?.capturedAt?.toISOString() ?? null,
    },
    fixedAssets: toDbMoney(fixedAssets),
    apCredit: toDbMoney(apCredit),
    apDebit: toDbMoney(apDebit),
    cashPurchaseClearingDebit: toDbMoney(cashPurchaseClearingDebit),
    cashPurchaseClearingCredit: toDbMoney(cashPurchaseClearingCredit),
    customerAdvances: toDbMoney(customerAdvances),
    draftAdvances: toDbMoney(draftAdvances),
    exchangeDebit: toDbMoney(exchangeDebit),
    exchangeCredit: toDbMoney(exchangeCredit),
    deliveryFloat: toDbMoney(deliveryFloat),
    deliveryFloatCustomerBacked: toDbMoney(deliveryFloatCustomerBacked),
    deliveryFeeHeldLiability: toDbMoney(deliveryFeeHeldLiability),
    deliveryFeeDueLiability: toDbMoney(deliveryFeeDueLiability),
    fulfillmentPassThroughLiability: toDbMoney(fulfillmentPassThroughLiability),
    fulfillmentDeferredRevenue: toDbMoney(fulfillmentDeferredRevenue),
    fulfillmentPayeeLiability: toDbMoney(fulfillmentPayeeLiability),
    fulfillmentCustomerCredit: toDbMoney(fulfillmentCustomerCredit),
    accruedSalaryLiability: toDbMoney(accruedSalaryLiability),
    payrollTaxPayable: toDbMoney(payrollTaxPayable),
    socialSecurityPayable: toDbMoney(socialSecurityPayable),
    eosProvision: toDbMoney(eosProvision),
    sadaqahPayable: toDbMoney(sadaqahPayable),
    sadaqahPrepaidAsset: toDbMoney(sadaqahPrepaidAsset),
    zakatPayable: toDbMoney(zakatPayable),
    employeeAdvanceReceivable: toDbMoney(employeeAdvanceReceivable),
    foreignCashUsdAsset: toDbMoney(foreignCashUsdAsset),
    cashInTransit: toDbMoney(cashInTransit),
    workInProgress: toDbMoney(workInProgress),
    grniLiability: toDbMoney(grniLiability),
    accruedExpensesLiability: toDbMoney(accruedExpensesLiability),
    taxPayable: toDbMoney(taxPayable),
    shiftVarianceSurplusLiability: toDbMoney(shiftVarianceSurplusLiability),
    dueFromBranches: toDbMoney(dueFromBranches),
    dueToBranches: toDbMoney(dueToBranches),
    totalAssets: toDbMoney(totalAssets),
    totalLiabilities: toDbMoney(totalLiabilities),
    equity: toDbMoney(equity),
    // الحقوق أعلاه موازنةُ إجبار (أصول − خصوم) تُبقي الميزانية متوازنةً بناءً — لا اشتقاقٌ من الدفتر.
    // نُصرّح بالأساس والوضع صراحةً كي لا تُقرأ موازنةُ الإجبار كأنها حقوقٌ حقيقيّة؛ وعند ACTIVE توجّه
    // الشاشةُ للميزانية المُدقّقة من الدفتر في الكشوفات النظامية (getStatutoryBalanceSheet) بدل التكرار.
    equityBasis: "FORCED_BALANCE" as const,
    accountingMode: (payrollMode?.mode ?? "OFF") as "OFF" | "SHADOW" | "ACTIVE",
    branchScoped: !!bId,
    arReconciled: arDrift.length === 0,
    apReconciled: apDrift.length === 0,
    arDriftCount: arDrift.length,
    apDriftCount: apDrift.length,
    asOf: asOf ?? null,
    historicalNote,
    interbranchNote,
  };
}

/* ============================ التدفّق النقدي (أساس نقدي مباشر) ============================ */

const PAY_METHOD_AR: Record<string, string> = {
  CASH: "نقدي",
  CARD: "بطاقة",
  CHECK: "صك",
  TRANSFER: "تحويل",
  WALLET: "محفظة",
  TELECOM: "رصيد زين",
};

export interface CashFlowLine {
  key: string;
  label: string;
  amount: string;
}
export interface CashFlowMovementGroup {
  inflows: CashFlowLine[];
  outflows: CashFlowLine[];
  totalIn: string;
  totalOut: string;
  net: string;
}
export interface CashFlowResult extends CashFlowMovementGroup {
  period: { from: string; to: string };
  purpose: "PAYMENT_MOVEMENTS";
  dateBasis: "CASH_EVENT_AT";
  internal: CashFlowMovementGroup;
}

export async function getCashFlow(opts: {
  from: string;
  to: string;
  branchId?: number;
}): Promise<CashFlowResult> {
  const emptyGroup = (): CashFlowMovementGroup => ({
    inflows: [], outflows: [], totalIn: "0.00", totalOut: "0.00", net: "0.00",
  });
  const base: CashFlowResult = {
    period: { from: opts.from, to: opts.to }, purpose: "PAYMENT_MOVEMENTS",
    dateBasis: "CASH_EVENT_AT", ...emptyGroup(), internal: emptyGroup(),
  };
  const db = getDb();
  if (!db) return base;
  const { start, endExclusive } = utcDayRange(opts.from, opts.to);
  const rows = rowsOf(await db.execute(sql`
    SELECT r.direction, r.paymentMethod AS method,
      ${internalCashMovementSql()} AS internalMovement,
      CAST(COALESCE(SUM(r.amount), 0) AS CHAR) AS amount
    FROM receipts r
    WHERE r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
      AND r.receiptApprovalStatus = 'APPROVED'
      AND r.cashEventAt >= ${start.toISOString().slice(0, 19).replace("T", " ")}
      AND r.cashEventAt < ${endExclusive.toISOString().slice(0, 19).replace("T", " ")}
      AND ${notNettedSaleCorrectionReversalRawSql("r", "CASH_EVENT_DAY")}
      ${opts.branchId ? sql`AND r.branchId = ${opts.branchId}` : sql``}
    GROUP BY r.direction, r.paymentMethod, internalMovement
  `));
  for (const row of rows) {
    const group = Number(row.internalMovement) === 1 ? base.internal : base;
    const line = {
      key: String(row.method), label: PAY_METHOD_AR[String(row.method)] ?? String(row.method),
      amount: toDbMoney(money(row.amount ?? 0)),
    };
    if (row.direction === "IN") {
      group.inflows.push(line);
      group.totalIn = toDbMoney(money(group.totalIn).plus(line.amount));
    } else {
      group.outflows.push(line);
      group.totalOut = toDbMoney(money(group.totalOut).plus(line.amount));
    }
    group.net = toDbMoney(money(group.totalIn).minus(group.totalOut));
  }
  return base;
}
