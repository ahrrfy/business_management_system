import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import {
  charityDisbursements,
  exchangeTransactions,
  users,
  zakatAssessments,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import {
  computeZakatAssessment,
  type ZakatCalculationOptions,
  type ZakatSystemSnapshot,
} from "../../../shared/zakatCalculator";
import {
  extractZakatAssessmentCycleYear,
  resolveTargetZakatCycleYear,
  type ZakatCalendarType,
  type ZakatEquitySourceRole,
  type ZakatInventoryValuationMode,
} from "../../../shared/zakatSadaqahTerms";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import {
  MATERIALIZED_RECEIPT_STATUS_SQL,
  type CashBucket,
} from "../cash/cashAvailability";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { nextCounterValue } from "../numbering";
import { getFinancialPosition } from "../reportsFinancialService";
import { withTx, type Actor } from "../tx";
import {
  executeCharityDisbursementInTx,
  type CharityPaymentMethod,
} from "./disbursementHelper";
import {
  assertRolesPostingReadinessTx,
  postZakatEquityAccrualEntryTx,
  postZakatEquityReversalEntryTx,
} from "./posting";

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  const data = (res as unknown[][])?.[0] ?? res;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
}

/**
 * يبني لقطة المركز الزكوي الحيّة يوم الجرد الفعلي من دفاتر النظام والمخزون المملوك
 * (بالتقييمين: سعر البيع السائد ومتوسط التكلفة)، شاملاً القروض الحسنة والـ GRNI غير المفوترة.
 */
export async function readLiveZakatSnapshot(
  asOfDate?: string,
  existingTx?: Tx,
): Promise<ZakatSystemSnapshot> {
  const todayStr = toDateStr();
  const effectiveAsOf = asOfDate?.trim() || todayStr;
  if (effectiveAsOf !== todayStr) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "التقاط المركز الزكوي الفوري متاح لتاريخ اليوم الفعلي فقط",
        why: `جرد عروض التجارة بأسعار البيع السائدة وأوامر الشغل قيد التنفيذ يعتمد الأرصدة الفورية (${todayStr}) ولا يُعاد تركيبه بأثر رجعي لتاريخ (${effectiveAsOf})`,
        doThis: "التقط مسودة الشهادة بتاريخ اليوم لتجميد اللقطة في السجل ثم راجعها واعتمدها",
      }),
    });
  }

  const rootDb = getDb();
  if (!existingTx && !rootDb) {
    return {
      asOfDate: effectiveAsOf,
      cashAndDrawers: "0.00",
      treasuryAndTransit: "0.00",
      bankAndCards: "0.00",
      electronicWallets: "0.00",
      telecomAndDigitalWallets: "0.00",
      exchangeDebitBalances: "0.00",
      collectibleCustomerAr: "0.00",
      courierCodFloat: "0.00",
      supplierAndEmployeeAdvances: "0.00",
      goodLoansReceivable: "0.00",
      ownedInventoryAtSellingPrice: "0.00",
      ownedInventoryAtWavgCost: "0.00",
      workInProgressAtCost: "0.00",
      supplierApAndGrni: "0.00",
      consignmentPayable: "0.00",
      customerAdvancesAndDeferred: "0.00",
      deliveryFeesHeldAndDue: "0.00",
      accruedSalariesAndPayrollTaxes: "0.00",
      accruedUnpaidExpenses: "0.00",
      unpaidSadaqahPool: "0.00",
      exchangeAndShortTermPayables: "0.00",
      exemptFixedAssetsNbv: "0.00",
      exemptUnsoldConsignmentValue: "0.00",
      excludedLongTermEosProvision: "0.00",
      negativeStockItemsCount: 0,
    };
  }

  const runInConsistentSnapshot = async (db: Tx): Promise<ZakatSystemSnapshot> => {
    const fp = await getFinancialPosition({
      verify: false,
      executor: db,
    });

  // 1. تقويم المخزون المملوك (عروض التجارة: يستثني الأمانة والخدمات والبكجات والأرصدة السالبة) + البضاعة بالطريق
  const ownedStockRows = rowsOf(
    await db.execute(sql`
      SELECT
        CAST(GREATEST(bs.quantity, 0) AS CHAR) AS qty,
        CAST(pv.costPrice AS CHAR) AS costPrice,
        vp.retailPrice,
        vp.retailFactor,
        vp.wholesalePrice,
        vp.wholesaleFactor
      FROM branchStock bs
      INNER JOIN productVariants pv ON pv.id = bs.variantId
      INNER JOIN products p ON p.id = pv.productId
      LEFT JOIN (
        SELECT
          ranked.variantId,
          MAX(CASE WHEN ranked.priceTier = 'RETAIL' THEN CAST(ranked.price AS CHAR) END) AS retailPrice,
          MAX(CASE WHEN ranked.priceTier = 'RETAIL' THEN CAST(ranked.conversionFactor AS CHAR) END) AS retailFactor,
          MAX(CASE WHEN ranked.priceTier = 'WHOLESALE' THEN CAST(ranked.price AS CHAR) END) AS wholesalePrice,
          MAX(CASE WHEN ranked.priceTier = 'WHOLESALE' THEN CAST(ranked.conversionFactor AS CHAR) END) AS wholesaleFactor
        FROM (
          SELECT
            pu.variantId,
            pp.priceTier,
            pp.price,
            pu.conversionFactor,
            ROW_NUMBER() OVER (
              PARTITION BY pu.variantId, pp.priceTier
              ORDER BY pu.isBaseUnit DESC, pu.conversionFactor ASC, pu.id ASC
            ) AS rn
          FROM productUnits pu
          INNER JOIN productPrices pp ON pp.productUnitId = pu.id
          WHERE pp.priceTier IN ('RETAIL', 'WHOLESALE')
            AND (pu.isActive IS NULL OR pu.isActive = TRUE)
        ) ranked
        WHERE ranked.rn = 1
        GROUP BY ranked.variantId
      ) vp ON vp.variantId = pv.id
      WHERE p.isConsignment = FALSE
        AND p.isService = FALSE
        AND p.isBundle = FALSE
        AND bs.quantity > 0
    `),
  );

  const inTransitRows = rowsOf(
    await db.execute(sql`
      SELECT
        CAST((stl.quantitySent - COALESCE(stl.quantityReceived, 0)) * COALESCE(stlbc.componentBaseQuantity, 1) AS CHAR) AS qty,
        CAST(pv2.costPrice AS CHAR) AS costPrice,
        vp2.retailPrice,
        vp2.retailFactor
      FROM stockTransfers st
      INNER JOIN stockTransferLines stl ON stl.transferId = st.id
      LEFT JOIN stockTransferLineBundleComponents stlbc ON stlbc.transferLineId = stl.id
      INNER JOIN productVariants pv2 ON pv2.id = COALESCE(stlbc.componentVariantId, stl.variantId)
      INNER JOIN products p2 ON p2.id = pv2.productId
      LEFT JOIN (
        SELECT
          ranked.variantId,
          CAST(ranked.price AS CHAR) AS retailPrice,
          CAST(ranked.conversionFactor AS CHAR) AS retailFactor
        FROM (
          SELECT
            pu.variantId,
            pp.price,
            pu.conversionFactor,
            ROW_NUMBER() OVER (
              PARTITION BY pu.variantId
              ORDER BY pu.isBaseUnit DESC, pu.conversionFactor ASC, pu.id ASC
            ) AS rn
          FROM productUnits pu
          INNER JOIN productPrices pp ON pp.productUnitId = pu.id AND pp.priceTier = 'RETAIL'
          WHERE pu.isActive IS NULL OR pu.isActive = TRUE
        ) ranked
        WHERE ranked.rn = 1
      ) vp2 ON vp2.variantId = pv2.id
      WHERE st.transferStatus = 'IN_TRANSIT'
        AND p2.isConsignment = FALSE
        AND p2.isService = FALSE
        AND p2.isBundle = FALSE
    `),
  );

  let invSellingD = money(0);
  let invCostD = money(0);

  const accumulateStockRow = (row: Record<string, unknown>) => {
    const qty = money(String(row.qty ?? "0"));
    if (qty.lte(0)) return;
    const costUnit = money(String(row.costPrice ?? "0"));
    let sellUnit = costUnit;
    if (row.retailPrice != null && row.retailFactor != null) {
      const f = money(String(row.retailFactor));
      if (f.gt(0)) sellUnit = money(String(row.retailPrice)).div(f);
    } else if (row.wholesalePrice != null && row.wholesaleFactor != null) {
      const f = money(String(row.wholesaleFactor));
      if (f.gt(0)) sellUnit = money(String(row.wholesalePrice)).div(f);
    }
    invCostD = invCostD.plus(qty.times(costUnit));
    invSellingD = invSellingD.plus(qty.times(sellUnit));
  };

  for (const r of ownedStockRows) accumulateStockRow(r);
  for (const r of inTransitRows) accumulateStockRow(r);

  // 2. عدد الأصناف ذات الرصيد السالب + قيمة بضاعة الأمانة غير المباعة + مواد أوامر الشغل قيد التنفيذ
  const [negStockRow] = rowsOf(
    await db.execute(sql`
      SELECT COUNT(*) AS cnt
      FROM branchStock bs
      INNER JOIN productVariants pv ON pv.id = bs.variantId
      INNER JOIN products p ON p.id = pv.productId
      WHERE p.isConsignment = FALSE AND p.isService = FALSE AND p.isBundle = FALSE
        AND bs.quantity < 0
    `),
  );

  const [consigStockRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(GREATEST(bs.quantity, 0) * pv.costPrice), 0) AS CHAR) AS val
      FROM branchStock bs
      INNER JOIN productVariants pv ON pv.id = bs.variantId
      INNER JOIN products p ON p.id = pv.productId
      WHERE p.isConsignment = TRUE AND bs.quantity > 0
    `),
  );

  const [wipRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(materialsCost), 0) AS CHAR) AS val
      FROM workOrders
      WHERE workOrderStatus IN ('RECEIVED', 'IN_PROGRESS', 'READY')
        AND invoiceId IS NULL
    `),
  );

  // 3. الالتزامات الاستحقاقية غير المدفوعة خارج ذمم الموردين (شاملةً غير المدفوعة قيد طلب تصحيح لم يُعكس اعترافه بعد)
  const [accruedObRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(ao.recognizedAmount), 0) AS CHAR) AS val
      FROM accrualObligations ao
      WHERE ao.kind <> 'ASSET_ACQUISITION_SUPPLIER'
        AND (
          ao.status IN ('ACCRUED_UNPAID', 'PAYMENT_PENDING', 'PAYABLE_UNSETTLED')
          OR (
            ao.status = 'CORRECTION_PENDING'
            AND NOT EXISTS (
              SELECT 1 FROM accrualObligationEvents aoe
              WHERE aoe.obligationId = ao.id AND aoe.eventType = 'PAYMENT_SETTLED'
            )
            AND NOT EXISTS (
              SELECT 1 FROM accrualCorrectionRequests acr
              WHERE acr.obligationId = ao.id
                AND acr.status = 'PENDING'
                AND acr.previousObligationStatus = 'PAID'
            )
          )
        )
    `),
  );

  // 3-ب. القروض والسلف الحسنة القابلة للتحصيل (LOAN_RECEIVABLE) + بضاعة مستلمة غير مفوترة بعد (GRNI)
  const [deModeRow] = rowsOf(
    await db.execute(sql`
      SELECT mode, shadowCycleId AS cycleId FROM doubleEntrySettings WHERE id = 1 LIMIT 1
    `),
  ) as Array<{ mode?: string; cycleId?: string | null }>;
  const activeCycleId =
    deModeRow?.cycleId &&
    (deModeRow.mode === "ACTIVE" || deModeRow.mode === "SHADOW")
      ? deModeRow.cycleId
      : null;

  const [loanReceivableRow] = activeCycleId
    ? rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS val
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE je.status = 'POSTED'
            AND je.cycleId = ${activeCycleId}
            AND jl.role = 'LOAN_RECEIVABLE'
        `),
      )
    : rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(CASE WHEN r.direction = 'OUT' THEN r.amount ELSE -r.amount END), 0) AS CHAR) AS val
          FROM receipts r
          INNER JOIN voucherCategories vc ON vc.id = r.voucherCategoryId
          WHERE vc.postingRole = 'LOAN_RECEIVABLE'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND r.receiptApprovalStatus = 'APPROVED'
            AND NOT EXISTS (SELECT 1 FROM employeeAdvances ea WHERE ea.receiptId = r.id)
            AND NOT EXISTS (SELECT 1 FROM employeeAdvanceRepaymentRequests ear WHERE ear.receiptId = r.id)
        `),
      );

  const [unaccruedHrRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(
        COALESCE((
          SELECT SUM(esb.amount)
          FROM employeeSpotBonuses esb
          WHERE esb.status = 'APPROVED'
            AND esb.paidAt IS NULL
            AND (
              esb.payrollRunId IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM payrollRuns pr_s
                WHERE pr_s.id = esb.payrollRunId
                  AND pr_s.payrollStatus IN ('approved', 'paid')
              )
            )
        ), 0)
        + COALESCE((
          SELECT SUM(crl.commissionAmount)
          FROM commissionRunLines crl
          INNER JOIN commissionRuns cr ON cr.id = crl.runId
          WHERE cr.commissionRunStatus = 'approved'
            AND crl.commissionAmount > 0
            AND (
              cr.payrollRunId IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM payrollRuns pr_c
                WHERE pr_c.id = cr.payrollRunId
                  AND pr_c.payrollStatus IN ('approved', 'paid')
              )
            )
        ), 0)
      AS CHAR) AS val
    `),
  );

  const [loanPayableRow] = activeCycleId
    ? rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS val
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE je.status = 'POSTED'
            AND je.cycleId = ${activeCycleId}
            AND jl.role = 'LOAN_PAYABLE'
        `),
      )
    : rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END), 0) AS CHAR) AS val
          FROM receipts r
          INNER JOIN voucherCategories vc ON vc.id = r.voucherCategoryId
          WHERE vc.postingRole = 'LOAN_PAYABLE'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND r.receiptApprovalStatus = 'APPROVED'
        `),
      );

  const [unbilledGrniRow] = activeCycleId
    ? rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS val
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE je.status = 'POSTED'
            AND je.cycleId = ${activeCycleId}
            AND jl.role = 'GRNI'
        `),
      )
    : rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(CASE
            WHEN ae.dedupeKey LIKE 'GRNI:RECEIPT:%' THEN ae.amount
            WHEN ae.dedupeKey LIKE 'GRNI:RECEIPT_REVERSAL:%' THEN -ae.amount
            WHEN ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE:%' THEN -ae.cost
            WHEN ae.dedupeKey LIKE 'GRNI:SUPPLIER_INVOICE_REVERSAL:%' THEN ae.cost
            ELSE 0
          END), 0) AS CHAR) AS val
          FROM accountingEntries ae
          WHERE ae.entryType = 'ADJUST'
            AND ae.dedupeKey LIKE 'GRNI:%'
        `),
      );

  // 4. فصل النقد بالدرج عن الخزينة المركزية + إضافة التحويلات النقدية بالطريق (IN_TRANSIT) التي خُصمت من الخزينة ولم تُستلم بعد
  const [treasuryCashRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END), 0) AS CHAR) AS val
      FROM receipts r
      LEFT JOIN accountingEntries ae ON ae.receiptId = r.id AND ae.entryType IN ('PAYMENT_IN', 'PAYMENT_OUT')
      WHERE r.paymentMethod = 'CASH'
        AND r.cashBucket = 'TREASURY'
        AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
        AND r.receiptApprovalStatus = 'APPROVED'
    `),
  );
  const [cashInTransitRow] = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(t.amount), 0) AS CHAR) AS val
      FROM cashTransfers t
      LEFT JOIN receipts sent ON sent.id = t.sentReceiptId
      WHERE t.cashTransferStatus = 'IN_TRANSIT'
        AND (
          t.sentReceiptId IS NULL
          OR (
            sent.id IS NOT NULL
            AND sent.cashBucket = 'TREASURY'
            AND sent.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND sent.receiptApprovalStatus = 'APPROVED'
          )
        )
    `),
  );
  const [foreignCashUsdRow] = activeCycleId
    ? rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS CHAR) AS val
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE je.status = 'POSTED'
            AND je.cycleId = ${activeCycleId}
            AND jl.role = 'FOREIGN_CASH_USD'
        `),
      )
    : rowsOf(
        await db.execute(sql`
          SELECT CAST(COALESCE(SUM(CASE
            WHEN ${exchangeTransactions.type} IN ('FX_BUY', 'WITHDRAW') THEN ${exchangeTransactions.iqdAmount}
            WHEN ${exchangeTransactions.type} = 'DEPOSIT' THEN -${exchangeTransactions.iqdAmount}
            ELSE 0
          END), 0) AS CHAR) AS val
          FROM ${exchangeTransactions}
          WHERE ${exchangeTransactions.status} = 'ACTIVE'
            AND ${exchangeTransactions.currency} = 'USD'
            AND ${exchangeTransactions.branchId} IS NOT NULL
            AND ${exchangeTransactions.type} IN ('FX_BUY', 'WITHDRAW', 'DEPOSIT')
        `),
      );
  const totalCashD = Decimal.max(0, money(fp.cash));
  const treasuryCashD = Decimal.min(
    totalCashD,
    Decimal.max(0, money(String(treasuryCashRow?.val ?? "0"))),
  );
  const inTransitCashD = Decimal.max(
    0,
    money(String(cashInTransitRow?.val ?? "0")),
  );
  const foreignCashUsdD = Decimal.max(
    0,
    money(String(foreignCashUsdRow?.val ?? "0")),
  );
  const drawerCashD = Decimal.max(0, totalCashD.minus(treasuryCashD));

  // 5. صندوق الصدقة المتجمع غير المصروف من الميزانية
  const unpaidSadaqahPool = fp.sadaqahPayable;

  return {
    asOfDate: effectiveAsOf,
    cashAndDrawers: toDbMoney(round2(drawerCashD)),
    treasuryAndTransit: toDbMoney(
      round2(treasuryCashD.plus(inTransitCashD).plus(foreignCashUsdD)),
    ),
    bankAndCards: toDbMoney(
      round2(
        Decimal.max(0, money(fp.card))
          .plus(Decimal.max(0, money(fp.transfer)))
          .plus(Decimal.max(0, money(fp.check))),
      ),
    ),
    electronicWallets: toDbMoney(round2(Decimal.max(0, money(fp.wallet)))),
    telecomAndDigitalWallets: toDbMoney(
      round2(
        Decimal.max(0, money(fp.telecom)).plus(
          Decimal.max(0, money(fp.digitalWalletAsset)),
        ),
      ),
    ),
    exchangeDebitBalances: toDbMoney(
      round2(Decimal.max(0, money(fp.exchangeDebit))),
    ),
    collectibleCustomerAr: toDbMoney(round2(Decimal.max(0, money(fp.arDebit)))),
    courierCodFloat: toDbMoney(round2(Decimal.max(0, money(fp.deliveryFloat)))),
    supplierAndEmployeeAdvances: toDbMoney(
      round2(
        Decimal.max(0, money(fp.apDebit))
          .plus(Decimal.max(0, money(fp.cashPurchaseClearingDebit)))
          .plus(Decimal.max(0, money(fp.employeeAdvanceReceivable)))
          .plus(Decimal.max(0, money(fp.accruedSalaryLiability).neg()))
          .plus(Decimal.max(0, money(fp.payrollTaxPayable).neg()))
          .plus(Decimal.max(0, money(fp.socialSecurityPayable).neg())),
      ),
    ),
    goodLoansReceivable: toDbMoney(
      round2(Decimal.max(0, money(String(loanReceivableRow?.val ?? "0")))),
    ),
    ownedInventoryAtSellingPrice: toDbMoney(round2(invSellingD)),
    ownedInventoryAtWavgCost: toDbMoney(round2(invCostD)),
    workInProgressAtCost: toDbMoney(
      round2(Decimal.max(0, money(String(wipRow?.val ?? "0")))),
    ),

    supplierApAndGrni: toDbMoney(
      round2(
        Decimal.max(0, money(fp.apCredit))
          .plus(Decimal.max(0, money(fp.cashPurchaseClearingCredit)))
          .plus(Decimal.max(0, money(String(unbilledGrniRow?.val ?? "0")))),
      ),
    ),
    consignmentPayable: "0.00", // مدمج ضمن ذمم الموردين الدائنة في هذا النظام لمنع الازدواج
    customerAdvancesAndDeferred: toDbMoney(
      round2(
        Decimal.max(0, money(fp.arCredit))
          .plus(Decimal.max(0, money(fp.customerAdvances)))
          .plus(Decimal.max(0, money(fp.fulfillmentDeferredRevenue)))
          .plus(Decimal.max(0, money(fp.fulfillmentCustomerCredit))),
      ),
    ),
    deliveryFeesHeldAndDue: toDbMoney(
      round2(
        Decimal.max(0, money(fp.deliveryFeeHeldLiability)).plus(
          Decimal.max(0, money(fp.deliveryFeeDueLiability)),
        ),
      ),
    ),
    accruedSalariesAndPayrollTaxes: toDbMoney(
      round2(
        Decimal.max(0, money(fp.accruedSalaryLiability))
          .plus(Decimal.max(0, money(fp.payrollTaxPayable)))
          .plus(Decimal.max(0, money(fp.socialSecurityPayable)))
          .plus(Decimal.max(0, money(fp.employeeAdvanceReceivable).neg()))
          .plus(Decimal.max(0, money(String(unaccruedHrRow?.val ?? "0")))),
      ),
    ),
    accruedUnpaidExpenses: toDbMoney(
      round2(
        Decimal.max(0, money(String(accruedObRow?.val ?? "0")))
          .plus(Decimal.max(0, money(fp.fulfillmentPassThroughLiability)))
          .plus(Decimal.max(0, money(fp.fulfillmentPayeeLiability))),
      ),
    ),
    unpaidSadaqahPool: toDbMoney(round2(Decimal.max(0, money(unpaidSadaqahPool)))),
    exchangeAndShortTermPayables: toDbMoney(
      round2(
        Decimal.max(0, money(fp.exchangeCredit)).plus(
          Decimal.max(0, money(String(loanPayableRow?.val ?? "0"))),
        ),
      ),
    ),

    exemptFixedAssetsNbv: toDbMoney(
      round2(Decimal.max(0, money(fp.fixedAssets))),
    ),
    exemptUnsoldConsignmentValue: toDbMoney(
      round2(Decimal.max(0, money(String(consigStockRow?.val ?? "0")))),
    ),
    excludedLongTermEosProvision: toDbMoney(
      round2(Decimal.max(0, money(fp.eosProvision))),
    ),
    negativeStockItemsCount: Number(negStockRow?.cnt ?? 0),
  };
  };

  if (existingTx) {
    return runInConsistentSnapshot(existingTx);
  }
  return rootDb!.transaction(runInConsistentSnapshot, {
    accessMode: "read only",
    isolationLevel: "repeatable read",
  });
}

export async function previewZakatWorksheet(input: {
  draftId?: number | null;
  asOfDate?: string;
  calendarType: ZakatCalendarType;
  goldPrice24kIqd: string;
  inventoryValuationMode?: ZakatInventoryValuationMode;
  manualInventoryAdjustmentIqd?: string;
  doubtfulReceivablesDeductionIqd?: string;
  equitySourceRole?: ZakatEquitySourceRole;
}) {
  const goldD = money(input.goldPrice24kIqd);
  if (goldD.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سعر غرام الذهب عيار 24 مطلوب لاحتساب النصاب",
        why: "النصاب الشرعي للزكاة هو قيمة 85 غراماً من الذهب عيار 24 يوم الحول",
        doThis: "أدخل سعر الغرام الحالي بالدينار العراقي (مثلاً 135000)",
      }),
    });
  }
  let snapshot: ZakatSystemSnapshot | null = null;
  if (input.draftId != null) {
    const db = getDb();
    if (db) {
      const [existing] = await db
        .select({ snapshotJson: zakatAssessments.snapshotJson })
        .from(zakatAssessments)
        .where(eq(zakatAssessments.id, input.draftId))
        .limit(1);
      if (existing) {
        snapshot = existing.snapshotJson;
      }
    }
  }
  if (!snapshot) {
    snapshot = await readLiveZakatSnapshot(input.asOfDate);
  }
  const calculation = computeZakatAssessment(snapshot, {
    calendarType: input.calendarType,
    goldPrice24kIqd: input.goldPrice24kIqd,
    inventoryValuationMode: input.inventoryValuationMode ?? "SELLING_PRICE",
    manualInventoryAdjustmentIqd: input.manualInventoryAdjustmentIqd ?? "0.00",
    doubtfulReceivablesDeductionIqd:
      input.doubtfulReceivablesDeductionIqd ?? "0.00",
    equitySourceRole: input.equitySourceRole ?? "RETAINED_EARNINGS",
  });
  return { snapshot, calculation };
}

function computeZakatSnapshotHash(
  snapshot: ZakatSystemSnapshot,
  options: ZakatCalculationOptions,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ snapshot, options }))
    .digest("hex");
}

export async function saveZakatAssessmentDraft(
  input: {
    id?: number | null;
    label: string;
    asOfDate?: string;
    calendarType: ZakatCalendarType;
    inventoryValuationMode: ZakatInventoryValuationMode;
    equitySourceRole: ZakatEquitySourceRole;
    goldPrice24kIqd: string;
    manualInventoryAdjustmentIqd?: string;
    doubtfulReceivablesDeductionIqd?: string;
    notes?: string | null;
    refreshSnapshot?: boolean;
  },
  actor: Actor,
) {
  const goldD = round2(money(input.goldPrice24kIqd));
  if (goldD.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سعر غرام الذهب عيار 24 غير صالح",
        why: "يجب أن يكون سعر الغرام موجباً لحساب نصاب الـ 85 غراماً",
        doThis: "أدخل سعر غرام الذهب الخالص عيار 24 بالدينار العراقي",
      }),
    });
  }

  const label = input.label.trim() || `شهادة الزكاة السنوية — ${input.asOfDate ?? toDateStr()}`;

  return withTx(async (tx) => {
    let existingRow: typeof zakatAssessments.$inferSelect | null = null;

    if (input.id != null) {
      const [found] = await tx
        .select()
        .from(zakatAssessments)
        .where(eq(zakatAssessments.id, input.id))
        .for("update")
        .limit(1);
      if (!found) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "شهادة الزكاة غير موجودة",
            why: `لم يُعثر على مسودة شهادة زكاة بالمعرف (#${input.id})`,
            doThis: "حدّث الصفحة أو أنشئ مسودة شهادة جديدة",
          }),
        });
      }
      if (
        found.status === "APPROVED" ||
        found.status === "PARTIALLY_PAID" ||
        found.status === "PAID"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن تعديل شهادة زكاة معتمدة",
            why: "الشهادة اعتُمدت وحُمّل استحقاقها على حقوق الملكية بالفعل",
            doThis: "أنشئ شهادة حول جديد أو انتقل لتسديد الدفعات المستحقة",
          }),
        });
      }
      existingRow = found;
    }

    const snapshotToUse =
      existingRow && input.refreshSnapshot === false
        ? existingRow.snapshotJson
        : await readLiveZakatSnapshot(input.asOfDate, tx);

    const options: ZakatCalculationOptions = {
      calendarType: input.calendarType,
      goldPrice24kIqd: toDbMoney(goldD),
      inventoryValuationMode: input.inventoryValuationMode,
      manualInventoryAdjustmentIqd: toDbMoney(
        round2(money(input.manualInventoryAdjustmentIqd ?? "0")),
      ),
      doubtfulReceivablesDeductionIqd: toDbMoney(
        round2(money(input.doubtfulReceivablesDeductionIqd ?? "0")),
      ),
      equitySourceRole: input.equitySourceRole,
    };

    const calc = computeZakatAssessment(snapshotToUse, options);
    const snapshotHash = computeZakatSnapshotHash(snapshotToUse, options);

    let certId: number;
    let assessmentNumber: string;

    if (!existingRow) {
      const priorAssessments = await tx
        .select({
          id: zakatAssessments.id,
          assessmentNumber: zakatAssessments.assessmentNumber,
          asOfDate: zakatAssessments.asOfDate,
          status: zakatAssessments.status,
        })
        .from(zakatAssessments)
        .orderBy(asc(zakatAssessments.id))
        .for("update");

      const targetYear = resolveTargetZakatCycleYear(
        snapshotToUse.asOfDate,
        priorAssessments,
      );

      // حارس عدم تثنية الزكاة في العام الواحد («لا ثِنَى في الصدقة»): يمنع إصدار شهادة ثانية لدورة حول اعتُمدت بالفعل
      const alreadyFinalizedForYear = priorAssessments.find(
        (a) =>
          (a.status === "APPROVED" ||
            a.status === "PARTIALLY_PAID" ||
            a.status === "PAID") &&
          extractZakatAssessmentCycleYear(a.assessmentNumber, a.asOfDate) ===
            targetYear,
      );
      if (alreadyFinalizedForYear) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `تم احتساب واعتماد الزكاة السنوية لدورة عام (${targetYear}) مسبقاً`,
            why: `توجد شهادة معتمدة (${alreadyFinalizedForYear.assessmentNumber}) لهذا الحول السنوي، والزكاة تجب مرة واحدة سنوياً ولا تُكرر في عام واحد`,
            doThis:
              "راجع الشهادة المعتمدة الحالية لسداد المتبقي منها، أو انتظر حلول دورة شهر 10 للعام القادم",
          }),
        });
      }

      const year = String(targetYear);
      const seq = await nextCounterValue(tx, `zakat_cert_${year}`);
      assessmentNumber = `ZK-${year}-${String(seq).padStart(4, "0")}`;

      const [res] = await tx.insert(zakatAssessments).values({
        assessmentNumber,
        label: label.slice(0, 200),
        asOfDate: snapshotToUse.asOfDate,
        calendarType: input.calendarType,
        inventoryValuationMode: input.inventoryValuationMode,
        equitySourceRole: input.equitySourceRole,
        goldPrice24kIqd: calc.goldPrice24kIqd,
        nisabAmountIqd: calc.nisabAmountIqd,
        manualInventoryAdjustmentIqd: calc.manualInventoryAdjustmentIqd,
        doubtfulReceivablesDeductionIqd: calc.doubtfulReceivablesDeductionIqd,
        totalZakatableAssets: calc.totalZakatableAssets,
        totalDeductibleLiabilities: calc.totalDeductibleLiabilities,
        netZakatableBase: calc.netZakatableBase,
        isAboveNisab: calc.isAboveNisab,
        appliedRatePercent: calc.appliedRatePercent,
        zakatDueAmount: calc.zakatDueAmount,
        paidAmount: "0.00",
        status: "DRAFT",
        snapshotJson: snapshotToUse,
        calculationJson: calc,
        snapshotHash,
        notes: input.notes?.trim()?.slice(0, 500) || null,
        createdBy: actor.userId,
      });
      certId = extractInsertId(res);
    } else {
      certId = Number(existingRow.id);
      assessmentNumber = existingRow.assessmentNumber;
      await tx
        .update(zakatAssessments)
        .set({
          label: label.slice(0, 200),
          asOfDate: snapshotToUse.asOfDate,
          calendarType: input.calendarType,
          inventoryValuationMode: input.inventoryValuationMode,
          equitySourceRole: input.equitySourceRole,
          goldPrice24kIqd: calc.goldPrice24kIqd,
          nisabAmountIqd: calc.nisabAmountIqd,
          manualInventoryAdjustmentIqd: calc.manualInventoryAdjustmentIqd,
          doubtfulReceivablesDeductionIqd: calc.doubtfulReceivablesDeductionIqd,
          totalZakatableAssets: calc.totalZakatableAssets,
          totalDeductibleLiabilities: calc.totalDeductibleLiabilities,
          netZakatableBase: calc.netZakatableBase,
          isAboveNisab: calc.isAboveNisab,
          appliedRatePercent: calc.appliedRatePercent,
          zakatDueAmount: calc.zakatDueAmount,
          snapshotJson: snapshotToUse,
          calculationJson: calc,
          snapshotHash,
          notes:
            input.notes !== undefined
              ? input.notes?.trim()?.slice(0, 500) || null
              : existingRow.notes,
        })
        .where(eq(zakatAssessments.id, certId));
    }

    return {
      id: certId,
      assessmentNumber,
      status: "DRAFT" as const,
      calculation: calc,
    };
  });
}

export async function approveZakatAssessmentTx(
  tx: Tx,
  assessmentId: number,
  actor: Actor,
) {
  // حجز جميع صفوف فهرس الشهادات بترتيب المفتاح الأساسي التصاعدي الموحد (id ASC FOR UPDATE) أولاً
  // لمنع أي تعارض في ترتيب الأقفال (InnoDB deadlock) عند محاولة اعتماد مسودتين متوازيتين في نفس اللحظة.
  const allCerts = await tx
    .select({
      id: zakatAssessments.id,
      assessmentNumber: zakatAssessments.assessmentNumber,
      asOfDate: zakatAssessments.asOfDate,
      status: zakatAssessments.status,
    })
    .from(zakatAssessments)
    .orderBy(asc(zakatAssessments.id))
    .for("update");

  const targetMeta = allCerts.find(
    (c) => Number(c.id) === Number(assessmentId),
  );
  if (!targetMeta) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "شهادة الزكاة غير موجودة",
        why: `لا توجد شهادة زكاة بالمعرف (#${assessmentId})`,
        doThis: "احفظ مسودة شهادة الزكاة أولاً ثم اعتمدها",
      }),
    });
  }

  const [cert] = await tx
    .select()
    .from(zakatAssessments)
    .where(eq(zakatAssessments.id, assessmentId))
    .limit(1);

  if (!cert) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "شهادة الزكاة غير موجودة",
        why: `لا توجد شهادة زكاة بالمعرف (#${assessmentId})`,
        doThis: "احفظ مسودة شهادة الزكاة أولاً ثم اعتمدها",
      }),
    });
  }

  if (
    cert.status === "APPROVED" ||
    cert.status === "PARTIALLY_PAID" ||
    cert.status === "PAID"
  ) {
    return cert;
  }

  const certCycleYear = extractZakatAssessmentCycleYear(
    cert.assessmentNumber,
    cert.asOfDate,
  );
  const duplicateApproved = allCerts.find(
    (c) =>
      Number(c.id) !== Number(cert.id) &&
      (c.status === "APPROVED" ||
        c.status === "PARTIALLY_PAID" ||
        c.status === "PAID") &&
      extractZakatAssessmentCycleYear(c.assessmentNumber, c.asOfDate) ===
        certCycleYear,
  );
  if (duplicateApproved) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: `لا يمكن اعتماد شهادتي زكاة لنفس الدورة السنوية (${certCycleYear})`,
        why: `اعتُمدت مسبقاً الشهادة (${duplicateApproved.assessmentNumber}) لنفس الحول السنوي، فلا يُخصم استحقاق الزكاة مرتين في عام واحد`,
        doThis: "استخدم الشهادة المعتمدة القائمة لإتمام دفعات الصرف",
      }),
    });
  }

  const [freshActor] = await tx
    .select({
      id: users.id,
      isActive: users.isActive,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("share")
    .limit(1);

  if (!freshActor || !freshActor.isActive) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر اعتماد شهادة الزكاة",
        why: "حساب المستخدم غير نشط",
        doThis: "سجّل الدخول بحساب مالك أو إداري نشط",
      }),
    });
  }

  if (
    freshActor.isOwner !== true &&
    Number(cert.createdBy) === Number(actor.userId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "اعتماد شهادة الزكاة يتطلب المالك أو مراجعاً مستقلاً",
        why: "حسابك ليس حساب مالك، وفصل المهام يمنع اعتماد شهادة أعددتها بنفسك",
        doThis: "اطلب من المالك اعتماد شهادة الزكاة لخصمها من حقوق الملكية",
      }),
    });
  }

  const zakatDueD = round2(money(cert.zakatDueAmount));
  let accrualEntryId: number | null = null;
  if (zakatDueD.gt(0)) {
    await assertRolesPostingReadinessTx(
      tx,
      [cert.equitySourceRole, "ZAKAT_PAYABLE", "INTERBRANCH_CLEARING"],
      "اعتماد شهادة الزكاة السنوية",
    );
    accrualEntryId = await postZakatEquityAccrualEntryTx(tx, {
      assessmentId: Number(cert.id),
      equitySourceRole: cert.equitySourceRole,
      amount: zakatDueD,
      createdBy: actor.userId,
      notes: `إثبات فريضة الزكاة السنوية (${cert.assessmentNumber}) خصماً من حقوق الملكية`,
    });
  }

  const nextStatus = zakatDueD.gt(0) ? "APPROVED" : "PAID";
  await tx
    .update(zakatAssessments)
    .set({
      status: nextStatus,
      accrualEntryId,
      approvedBy: actor.userId,
      approvedAt: new Date(),
    })
    .where(eq(zakatAssessments.id, assessmentId));

  await logAuditTx(tx, actor, {
    action: "zakatSadaqah.approveAssessment",
    entityType: "zakatAssessment",
    entityId: assessmentId,
    oldValue: { status: cert.status },
    newValue: {
      status: nextStatus,
      assessmentNumber: cert.assessmentNumber,
      zakatDueAmount: String(cert.zakatDueAmount),
      equitySourceRole: cert.equitySourceRole,
      inventoryValuationMode: cert.inventoryValuationMode,
      accrualEntryId,
    },
  });

  const [updated] = await tx
    .select()
    .from(zakatAssessments)
    .where(eq(zakatAssessments.id, assessmentId))
    .limit(1);
  return updated!;
}

export async function approveZakatAssessment(
  input: { id: number },
  actor: Actor,
) {
  return withTx((tx) => approveZakatAssessmentTx(tx, input.id, actor));
}

export async function disburseZakatAssessment(
  input: {
    assessmentId: number;
    branchId: number;
    beneficiaryId?: number | null;
    beneficiaryName?: string | null;
    amount: string;
    paymentMethod: CharityPaymentMethod;
    cashBucket?: CashBucket | null;
    shiftId?: number | null;
    referenceNumber?: string | null;
    notes?: string | null;
    clientRequestId: string;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    let [cert] = await tx
      .select()
      .from(zakatAssessments)
      .where(eq(zakatAssessments.id, input.assessmentId))
      .for("update")
      .limit(1);

    if (!cert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "شهادة الزكاة غير موجودة",
          why: `لا توجد شهادة بالمعرف (#${input.assessmentId})`,
          doThis: "حدّث الصفحة واختر شهادة زكاة معتمدة",
        }),
      });
    }

    const [existingDisb] = await tx
      .select()
      .from(charityDisbursements)
      .where(eq(charityDisbursements.clientRequestId, input.clientRequestId.trim()))
      .limit(1);
    if (existingDisb) {
      const replayed = await executeCharityDisbursementInTx(
        tx,
        {
          kind: "ZAKAT_ASSESSMENT",
          zakatAssessmentId: Number(cert.id),
          branchId: input.branchId,
          beneficiaryId: input.beneficiaryId,
          beneficiaryName: input.beneficiaryName,
          amount: input.amount,
          paymentMethod: input.paymentMethod,
          cashBucket: input.cashBucket,
          shiftId: input.shiftId,
          referenceNumber: input.referenceNumber,
          notes: input.notes,
          clientRequestId: input.clientRequestId,
          makerUserIds: [cert.createdBy],
        },
        actor,
      );
      return {
        ...replayed,
        assessmentId: Number(cert.id),
        status: cert.status,
        remainingUnpaid: toDbMoney(
          Decimal.max(
            0,
            money(cert.zakatDueAmount).minus(money(cert.paidAmount)),
          ),
        ),
      };
    }

    if (cert.status === "DRAFT" || cert.status === "PENDING_APPROVAL") {
      cert = await approveZakatAssessmentTx(tx, Number(cert.id), actor);
    }

    const remainingD = round2(
      money(cert.zakatDueAmount).minus(money(cert.paidAmount)),
    );
    if (remainingD.lte(0) || cert.status === "PAID") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "شهادة الزكاة مسددة ومؤداة بالكامل",
          why: `تم أداء كامل فريضة الزكاة للشهادة (${cert.assessmentNumber}) ولا يوجد رصيد متبقٍ`,
          doThis: "راجع سجل دفعات الصرف للاطلاع على سندات الأداء الموثقة",
        }),
      });
    }

    const payD = round2(money(input.amount));
    if (payD.gt(remainingD)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الدفعة يتجاوز رصيد الزكاة المتبقي",
          why: `المبلغ المطلوب (${toDbMoney(payD)} د.ع) أكبر من المتبقي على الشهادة (${toDbMoney(remainingD)} د.ع)`,
          doThis: `أدخل مبلغاً لا يتجاوز (${toDbMoney(remainingD)} د.ع)`,
        }),
      });
    }

    const disb = await executeCharityDisbursementInTx(
      tx,
      {
        kind: "ZAKAT_ASSESSMENT",
        zakatAssessmentId: Number(cert.id),
        branchId: input.branchId,
        beneficiaryId: input.beneficiaryId,
        beneficiaryName: input.beneficiaryName,
        amount: toDbMoney(payD),
        paymentMethod: input.paymentMethod,
        cashBucket: input.cashBucket,
        shiftId: input.shiftId,
        referenceNumber: input.referenceNumber,
        notes: input.notes,
        clientRequestId: input.clientRequestId,
        makerUserIds: [cert.createdBy],
      },
      actor,
    );

    const nextPaidD = round2(money(cert.paidAmount).plus(payD));
    const nextStatus = nextPaidD.gte(money(cert.zakatDueAmount))
      ? "PAID"
      : "PARTIALLY_PAID";

    await tx
      .update(zakatAssessments)
      .set({
        paidAmount: toDbMoney(nextPaidD),
        status: nextStatus,
      })
      .where(eq(zakatAssessments.id, Number(cert.id)));

    return {
      ...disb,
      assessmentId: Number(cert.id),
      status: nextStatus,
      remainingUnpaid: toDbMoney(
        Decimal.max(0, money(cert.zakatDueAmount).minus(nextPaidD)),
      ),
    };
  });
}

/**
 * A7 (PR #6): إبطال شهادة زكاة معتمدة لم يُصرف منها أي مبلغ (`paidAmount == 0`) — مالك فقط.
 * يفعّل دالة `postZakatEquityReversalEntryTx` لعكس الاستحقاق على حقوق الملكية ويحفظ الشهادة بحالة VOID.
 */
export async function voidZakatAssessment(
  input: { assessmentId: number; reason: string },
  actor: Actor & { isOwner?: boolean },
) {
  if (!actor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "إبطال شهادة الزكاة المعتمدة محصور بالمالك فقط",
        why: "عكس قيد استحقاق الزكاة على حقوق الملكية قرار مالك حصري.",
        doThis: "اطلب من المالك تنفيذ إبطال الشهادة.",
      }),
    });
  }
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إبطال شهادة الزكاة قصير جداً",
        why: "يجب توثيق سبب إبطال الشهادة المعتمدة في سجل التدقيق.",
        doThis: "أدخل سبباً لا يقل عن ٥ أحرف ثم أعد التنفيذ.",
      }),
    });
  }

  return withTx(async (tx) => {
    const [cert] = await tx
      .select()
      .from(zakatAssessments)
      .where(eq(zakatAssessments.id, input.assessmentId))
      .for("update")
      .limit(1);
    if (!cert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "شهادة الزكاة غير موجودة",
          why: `لم يُعثر على شهادة زكاة بالمعرّف #${input.assessmentId}.`,
          doThis: "حدّث قائمة شهادات الزكاة واختر شهادة صحيحة.",
        }),
      });
    }
    if (cert.status === "VOID") {
      return {
        assessmentId: Number(cert.id),
        assessmentNumber: cert.assessmentNumber,
        status: "VOID" as const,
        idempotent: true,
      };
    }
    if (cert.status !== "APPROVED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إبطال شهادة الزكاة في حالتها الحالية",
          why: `حالة الشهادة (${cert.status}) يجب أن تكون APPROVED قبل أي صرف.`,
          doThis: "إذا كانت الشهادة مسوّدة فعدّلها مباشرة، وإذا صُرفت منها دفعات فاعكس الدفعات أولاً.",
        }),
      });
    }
    if (money(cert.paidAmount).gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إبطال شهادة زكاة صُرف منها مبلغ فعلي",
          why: `المصروف الفعلي على الشهادة يساوي ${money(cert.paidAmount).toFixed(2)} د.ع.`,
          doThis: "اعكس دفعات الصرف المرتبطة أولاً حتى يصبح المصروف صفراً ثم أبطل الشهادة.",
        }),
      });
    }

    const dueAmt = round2(money(cert.zakatDueAmount));
    let reversalEntryId: number | null = null;
    if (dueAmt.gt(0)) {
      reversalEntryId = await postZakatEquityReversalEntryTx(tx, {
        assessmentId: Number(cert.id),
        revision: 1,
        equitySourceRole: cert.equitySourceRole as ZakatEquitySourceRole,
        absAmount: dueAmt,
        createdBy: actor.userId,
        notes: `إبطال شهادة الزكاة ${cert.assessmentNumber} — ${reason}`,
      });
    }

    await tx
      .update(zakatAssessments)
      .set({
        status: "VOID",
        notes: `${cert.notes ? `${cert.notes} | ` : ""}مبطلة: ${reason}`.slice(0, 500),
      })
      .where(eq(zakatAssessments.id, Number(cert.id)));

    const auditBranchId = Number(actor.branchId ?? 0) > 0 ? Number(actor.branchId) : null;
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: auditBranchId },
      {
        action: "zakat.voidAssessment",
        entityType: "zakatAssessment",
        entityId: Number(cert.id),
        branchId: auditBranchId,
        newValue: {
          assessmentNumber: cert.assessmentNumber,
          reversedAmount: toDbMoney(dueAmt),
          reversalEntryId,
          reason,
        },
      },
    );

    return {
      assessmentId: Number(cert.id),
      assessmentNumber: cert.assessmentNumber,
      status: "VOID" as const,
      reversalEntryId,
      idempotent: false,
    };
  });
}

/** حذف مسوّدة شهادة زكاة لم تُعتمد بعد (بلا قيد مالي أو إيصال). */
export async function deleteZakatDraft(
  input: { assessmentId: number; reason: string },
  actor: Actor,
) {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب حذف مسوّدة الزكاة قصير جداً",
        why: "يجب كتابة سبب واضح لا يقل عن 5 أحرف لتوثيق الحذف في سجل التدقيق",
        doThis: "أدخل سبب الحذف ثم أعد المحاولة",
      }),
    });
  }
  return withTx(async (tx) => {
    const [cert] = await tx
      .select()
      .from(zakatAssessments)
      .where(eq(zakatAssessments.id, input.assessmentId))
      .for("update")
      .limit(1);
    if (!cert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "مسوّدة شهادة الزكاة غير موجودة",
          why: `لم يُعثر على شهادة بالمعرّف #${input.assessmentId}`,
          doThis: "حدّث قائمة شهادات الزكاة",
        }),
      });
    }
    if (cert.status !== "DRAFT") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن حذف شهادة زكاة ليست في حالة مسوّدة",
          why: `حالة الشهادة الحالية هي (${cert.status})`,
          doThis: "استخدم «إبطال الشهادة» للشهادات المعتمدة غير المصروفة",
        }),
      });
    }
    if (money(cert.paidAmount).gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حذف مسوّدة عليها مبالغ مصروفة",
          why: "المسوّدة مرتبطة بمبلغ مدفوع غير صفري",
          doThis: "راجع دفعات الصرف المرتبطة أولاً",
        }),
      });
    }
    await tx.delete(zakatAssessments).where(eq(zakatAssessments.id, Number(cert.id)));
    const auditBranchId = Number(actor.branchId ?? 0) > 0 ? Number(actor.branchId) : null;
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: auditBranchId },
      {
        action: "zakat.deleteDraft",
        entityType: "zakatAssessment",
        entityId: Number(cert.id),
        branchId: auditBranchId,
        newValue: { assessmentNumber: cert.assessmentNumber, reason },
      },
    );
    return {
      assessmentId: Number(cert.id),
      assessmentNumber: cert.assessmentNumber,
      deleted: true as const,
    };
  });
}

export async function listZakatAssessments(opts?: { draftLimit?: number }) {
  const db = getDb();
  if (!db) return [];
  const draftLimit = Math.min(Math.max(opts?.draftLimit ?? 200, 1), 500);
  const finalizedStatuses: Array<"APPROVED" | "PARTIALLY_PAID" | "PAID"> = [
    "APPROVED",
    "PARTIALLY_PAID",
    "PAID",
  ];
  const [finalizedRows, recentDraftRows] = await Promise.all([
    db
      .select()
      .from(zakatAssessments)
      .where(inArray(zakatAssessments.status, finalizedStatuses))
      .orderBy(desc(zakatAssessments.id)),
    db
      .select()
      .from(zakatAssessments)
      .where(notInArray(zakatAssessments.status, finalizedStatuses))
      .orderBy(desc(zakatAssessments.id))
      .limit(draftLimit),
  ]);
  const rows = [...finalizedRows, ...recentDraftRows].sort(
    (a, b) => Number(b.id) - Number(a.id),
  );

  return rows.map((r) => ({
    id: Number(r.id),
    assessmentNumber: r.assessmentNumber,
    label: r.label,
    asOfDate: r.asOfDate,
    calendarType: r.calendarType,
    inventoryValuationMode: r.inventoryValuationMode,
    equitySourceRole: r.equitySourceRole,
    goldPrice24kIqd: String(r.goldPrice24kIqd),
    nisabAmountIqd: String(r.nisabAmountIqd),
    manualInventoryAdjustmentIqd: String(r.manualInventoryAdjustmentIqd),
    doubtfulReceivablesDeductionIqd: String(r.doubtfulReceivablesDeductionIqd),
    totalZakatableAssets: String(r.totalZakatableAssets),
    totalDeductibleLiabilities: String(r.totalDeductibleLiabilities),
    netZakatableBase: String(r.netZakatableBase),
    isAboveNisab: r.isAboveNisab,
    appliedRatePercent: String(r.appliedRatePercent),
    zakatDueAmount: String(r.zakatDueAmount),
    paidAmount: String(r.paidAmount),
    remainingUnpaid: toDbMoney(
      Decimal.max(0, money(r.zakatDueAmount).minus(money(r.paidAmount))),
    ),
    status: r.status,
    snapshotJson: r.snapshotJson,
    calculationJson: r.calculationJson,
    notes: r.notes,
    createdBy: Number(r.createdBy),
    approvedBy: r.approvedBy != null ? Number(r.approvedBy) : null,
    approvedAt: r.approvedAt,
    createdAt: r.createdAt,
  }));
}
