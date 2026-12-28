import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  commissionRunLines,
  commissionRuns,
  customerReceiptAllocations,
  customerReceiptSettlements,
  deliveryConsignments,
  deliveryRemittanceLines,
  digitalSaleDetails,
  employeeAdvances,
  employees,
  invoiceAttributions,
  invoiceItems,
  invoices,
  journalEntries,
  journalLines,
  orderPayments,
  products,
  productVariants,
  receipts,
  workOrderEvents,
  workOrders,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { recomputeDraftPayrollItemTx } from "../payroll/recomputeDraftItem";
import {
  applyPlanTier,
  loadPlans,
  type EligibleRow,
  type PlanWithTiers,
} from "./engine";
import { periodDateRange } from "./period";

export interface ClawbackBreakdownEntry {
  originPeriod: string;
  originRunId: number;
  originLineId: number;
  returnedBaseInPeriod: string;
  priorReturnedBase: string;
  commissionBefore: string;
  commissionAfter: string;
  clawbackDelta: string;
}

export interface EmployeeHistoricalClawback {
  employeeId: number;
  userId: number;
  clawedReturnBase: Decimal;
  clawedBadDebtBase: Decimal;
  clawbackCommission: Decimal;
  breakdown: ClawbackBreakdownEntry[];
}

export interface EligibleWithClawbackFlag extends EligibleRow {
  clawbackOnly?: boolean;
}

interface RawAttributedReturnRow {
  invoiceId: number;
  sellerId: number;
  returnBase: Decimal;
  returnCostBase: Decimal;
  returnPeriod: string;
  isBadDebtWriteOff: boolean;
  isFullVoid: boolean;
  shareRatio: Decimal;
  fullVoidSourceType: "WORKORDER" | "ONLINE" | null;
  role: string | null;
}

async function queryAttributedReturnRows(
  runner: DB | Tx,
  fromDate: string,
  toExclusiveDate: string,
  invoiceFilter?: number[],
): Promise<RawAttributedReturnRow[]> {
  if (invoiceFilter && invoiceFilter.length === 0) return [];

  const effectiveShare = sql`COALESCE(${invoiceAttributions.sharePct}, 1)`;
  const digitalSales = runner
    .select({
      invoiceId: digitalSaleDetails.invoiceId,
      revenue: sql<string>`SUM(${digitalSaleDetails.sellPriceSnapshot})`.as(
        "clawDigitalRevenue",
      ),
    })
    .from(digitalSaleDetails)
    .groupBy(digitalSaleDetails.invoiceId)
    .as("clawDigitalSales");
  const isDigitalCatalogLineSql = sql`(
    ${products.productType} IN ('DIGITAL_CARD', 'DIGITAL')
    OR EXISTS (
      SELECT 1 FROM \`digitalSaleDetails\` dsd
      WHERE dsd.\`invoiceItemId\` = ${invoiceItems.id}
    )
  )`;
  const paidLineTotals = runner
    .select({
      invoiceId: invoiceItems.invoiceId,
      allPaidTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "clawAllPaidTotal",
      ),
      digitalCatalogTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 AND ${isDigitalCatalogLineSql} THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "clawDigitalCatalogTotal",
      ),
    })
    .from(invoiceItems)
    .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .groupBy(invoiceItems.invoiceId)
    .as("clawPaidLineTotals");
  const effectiveDigitalRevenueSql = sql`GREATEST(
    COALESCE(${paidLineTotals.digitalCatalogTotal}, 0),
    COALESCE(${digitalSales.revenue}, 0)
  )`;
  const nonDigitalRatioSql = sql`(
    CASE
      WHEN ${effectiveDigitalRevenueSql} <= 0 THEN 1
      WHEN COALESCE(${paidLineTotals.allPaidTotal}, 0) <= 0 THEN 0
      ELSE GREATEST(0, (COALESCE(${paidLineTotals.allPaidTotal}, 0) - ${effectiveDigitalRevenueSql}) / COALESCE(${paidLineTotals.allPaidTotal}, 0))
    END
  )`;
  const nonDeliveryRatioSql = sql`(
    CASE
      WHEN COALESCE(${invoices.total}, 0) <= 0 THEN 1
      ELSE GREATEST(0, (COALESCE(${invoices.total}, 0) - COALESCE(${invoices.deliveryFee}, 0)) / COALESCE(${invoices.total}, 0))
    END
  )`;
  const deliveryRevDebits = runner
    .select({
      entryId: journalEntries.entryId,
      deliveryRevDebit: sql<string>`COALESCE(SUM(${journalLines.debit}), 0)`.as(
        "clawDeliveryRevDebit",
      ),
    })
    .from(journalEntries)
    .innerJoin(journalLines, eq(journalLines.journalId, journalEntries.id))
    .where(
      and(
        isNotNull(journalEntries.entryId),
        eq(journalEntries.status, "POSTED"),
        eq(journalLines.role, "DELIVERY_REVENUE"),
      ),
    )
    .groupBy(journalEntries.entryId)
    .as("clawDeliveryRevDebits");
  const woByDirectInvoice = runner
    .select({
      invoiceId: workOrders.invoiceId,
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "clawWoDirectCreatedBy",
      ),
    })
    .from(workOrders)
    .where(isNotNull(workOrders.invoiceId))
    .groupBy(workOrders.invoiceId)
    .as("clawWorkOrdersDirect");
  const woByItemInvoice = runner
    .select({
      invoiceId: invoiceItems.invoiceId,
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "clawWoItemCreatedBy",
      ),
    })
    .from(invoiceItems)
    .innerJoin(workOrders, eq(workOrders.id, invoiceItems.workOrderId))
    .where(isNotNull(invoiceItems.workOrderId))
    .groupBy(invoiceItems.invoiceId)
    .as("clawWorkOrdersByItem");
  const reversedEventInvoiceId = sql<number>`CAST(SUBSTRING_INDEX(${workOrderEvents.eventKey}, ':', -1) AS UNSIGNED)`;
  const woByReversedEvent = runner
    .select({
      invoiceId: reversedEventInvoiceId.as("clawRevInvoiceId"),
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "clawWoEventCreatedBy",
      ),
    })
    .from(workOrderEvents)
    .innerJoin(workOrders, eq(workOrders.id, workOrderEvents.workOrderId))
    .where(
      and(
        eq(workOrderEvents.eventType, "REVERSED"),
        sql`${workOrderEvents.eventKey} REGEXP ':[0-9]+$'`,
      ),
    )
    .groupBy(reversedEventInvoiceId)
    .as("clawWorkOrdersByEvent");
  const woBySourceId = alias(workOrders, "clawWorkOrdersBySource");
  const resolvedWorkOrderCreatorSql = sql<number | null>`COALESCE(
    ${woByDirectInvoice.createdBy},
    ${woByItemInvoice.createdBy},
    ${woByReversedEvent.createdBy},
    ${woBySourceId.createdBy}
  )`;
  const isDigitalReturn = sql`(COALESCE(${accountingEntries.postingProfile}, '') = 'RETURN_SALE_DIGITAL'
    OR COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'DIGITAL:REV:%')`;
  const isBadDebtWriteOff = sql`(${accountingEntries.entryType} = 'ADJUST' AND COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'AR_BAD_DEBT_WRITEOFF:%')`;

  const effectiveDeliveryRevReturnSql = sql`COALESCE(
    ${deliveryRevDebits.deliveryRevDebit},
    CASE
      WHEN COALESCE(${invoices.deliveryFee}, 0) > 0
        AND ABS(${accountingEntries.revenue}) > GREATEST(0, COALESCE(${invoices.subtotal}, 0) - COALESCE(${invoices.discountAmount}, 0))
      THEN LEAST(
        COALESCE(${invoices.deliveryFee}, 0),
        GREATEST(0, ABS(${accountingEntries.revenue}) - GREATEST(0, COALESCE(${invoices.subtotal}, 0) - COALESCE(${invoices.discountAmount}, 0)))
      )
      ELSE 0
    END
  )`;

  const rows = await runner
    .select({
      invoiceId: accountingEntries.invoiceId,
      sellerId: sql<number | null>`COALESCE(
        ${invoiceAttributions.userId},
        CASE WHEN ${invoices.sourceType} = 'WORKORDER' THEN ${resolvedWorkOrderCreatorSql} END,
        ${invoices.createdBy}
      )`.as("clawSellerId"),
      sourceType: invoices.sourceType,
      invoiceStatus: invoices.status,
      role: invoiceAttributions.role,
      isBadDebt: sql<number>`CASE WHEN ${isBadDebtWriteOff} THEN 1 ELSE 0 END`.as("clawIsBadDebt"),
      shareRatio: sql<string>`CAST(MAX(${effectiveShare}) AS CHAR)`.as("clawShareRatio"),
      returnPos: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${isBadDebtWriteOff}
          THEN ${accountingEntries.amount} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
          ELSE GREATEST(0, ABS(${accountingEntries.revenue}) - ${effectiveDeliveryRevReturnSql}) * ${effectiveShare}
        END
      ), 0) AS CHAR)`,
      returnCostPos: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${isBadDebtWriteOff} THEN 0
          ELSE ABS(COALESCE(${accountingEntries.cost}, 0)) * ${effectiveShare}
        END
      ), 0) AS CHAR)`,
      returnPeriod: sql<string>`DATE_FORMAT(${accountingEntries.entryDate}, '%Y-%m')`.as(
        "clawReturnPeriod",
      ),
    })
    .from(accountingEntries)
    .innerJoin(invoices, eq(invoices.id, accountingEntries.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(deliveryRevDebits, eq(deliveryRevDebits.entryId, accountingEntries.id))
    .leftJoin(
      invoiceAttributions,
      eq(invoiceAttributions.invoiceId, invoices.id),
    )
    .leftJoin(woByDirectInvoice, eq(woByDirectInvoice.invoiceId, invoices.id))
    .leftJoin(woByItemInvoice, eq(woByItemInvoice.invoiceId, invoices.id))
    .leftJoin(woByReversedEvent, eq(woByReversedEvent.invoiceId, invoices.id))
    .leftJoin(
      woBySourceId,
      and(
        eq(invoices.sourceType, "WORKORDER"),
        sql`${invoices.sourceId} REGEXP '^(WO-)?[0-9]+(:R[0-9]+)?$'`,
        eq(
          woBySourceId.id,
          sql`CAST(SUBSTRING_INDEX(CASE WHEN ${invoices.sourceId} LIKE 'WO-%' THEN SUBSTRING(${invoices.sourceId}, 4) ELSE ${invoices.sourceId} END, ':', 1) AS UNSIGNED)`,
        ),
      ),
    )
    .where(
      and(
        isNotNull(accountingEntries.invoiceId),
        sql`(
          (${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn})
          OR ${isBadDebtWriteOff}
        )`,
        sql`${accountingEntries.entryDate} >= ${fromDate}`,
        sql`${accountingEntries.entryDate} < ${toExclusiveDate}`,
        invoiceFilter ? inArray(accountingEntries.invoiceId, invoiceFilter) : undefined,
      ),
    )
    .groupBy(
      accountingEntries.invoiceId,
      sql`clawSellerId`,
      invoices.sourceType,
      invoices.status,
      invoiceAttributions.role,
      sql`clawIsBadDebt`,
      sql`clawReturnPeriod`,
    );

  const out: RawAttributedReturnRow[] = [];
  for (const r of rows) {
    if (r.invoiceId == null || r.sellerId == null) continue;
    const isBadDebtWriteOff = Number(r.isBadDebt) === 1;
    const returnBase = isBadDebtWriteOff
      ? round2(money(r.returnPos))
      : round2(money(r.returnPos).abs());
    if (isBadDebtWriteOff ? returnBase.isZero() : returnBase.lte(0)) continue;
    const isFullVoid =
      r.invoiceStatus === "RETURNED" ||
      r.invoiceStatus === "CANCELLED" ||
      r.invoiceStatus === "SUPERSEDED";
    const fullVoidSourceType =
      !isBadDebtWriteOff && isFullVoid && (r.sourceType === "WORKORDER" || r.sourceType === "ONLINE")
        ? (r.sourceType as "WORKORDER" | "ONLINE")
        : null;
    out.push({
      invoiceId: Number(r.invoiceId),
      sellerId: Number(r.sellerId),
      returnBase,
      returnCostBase: round2(money(r.returnCostPos ?? "0").abs()),
      returnPeriod: String(r.returnPeriod),
      isBadDebtWriteOff,
      isFullVoid,
      shareRatio: money(r.shareRatio ?? "1"),
      fullVoidSourceType,
      role: r.role ? String(r.role) : null,
    });
  }
  return out;
}

/**
 * C-05: يتتبع الفواتير المرتجعة في الشهر `period` إلى تشغيلة شهر بيعها الأصلي المعتمدة (`M1 < period`)
 * ليحسب الهبوط الهامشي الحقيقي في عمولة `M1` (شاملاً كسر الشريحة أو فقدان `fixedBonus`) دون خصم مزدوج عبر الأشهر.
 */
export async function computeHistoricalReturnClawbacksTx(
  tx: DB | Tx,
  period: string,
  scopedBranchId: number | null,
  existingEligibleIds: Set<number>,
  loadedPlans?: Map<number, PlanWithTiers>,
): Promise<{
  extraEligible: EligibleWithClawbackFlag[];
  clawbackByEmployee: Map<number, EmployeeHistoricalClawback>;
}> {
  const { from, toExclusive } = periodDateRange(period);
  const currentReturns = await queryAttributedReturnRows(tx, from, toExclusive);
  if (currentReturns.length === 0) {
    return { extraEligible: [], clawbackByEmployee: new Map() };
  }

  const distinctInvoiceIds = Array.from(
    new Set(currentReturns.map((r) => r.invoiceId)),
  );
  const saleOriginRows = await tx
    .select({
      invoiceId: accountingEntries.invoiceId,
      salePeriod: sql<string>`DATE_FORMAT(MIN(${accountingEntries.entryDate}), '%Y-%m')`,
    })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "SALE"),
        inArray(accountingEntries.invoiceId, distinctInvoiceIds),
      ),
    )
    .groupBy(accountingEntries.invoiceId);

  const originPeriodByInvoice = new Map<number, string>();
  for (const row of saleOriginRows) {
    if (row.invoiceId == null || !row.salePeriod) continue;
    if (String(row.salePeriod) < period) {
      originPeriodByInvoice.set(Number(row.invoiceId), String(row.salePeriod));
    }
  }
  if (originPeriodByInvoice.size === 0) {
    return { extraEligible: [], clawbackByEmployee: new Map() };
  }

  // استكشاف أشهر البيع الأصلية للمرتجعات الحالية لجلب المرتجعات الوسيطة (بين M1 و period) وحساب سقف المحصّل الفعلي لكل فاتورة
  const currentOriginPeriods = Array.from(
    new Set(Array.from(originPeriodByInvoice.values())),
  ).sort();
  const earliestOriginStart = periodDateRange(currentOriginPeriods[0]!).from;
  const intermediateReturnsRaw = await queryAttributedReturnRows(
    tx,
    earliestOriginStart,
    from,
  );
  const intermediateInvoiceIds = Array.from(
    new Set(intermediateReturnsRaw.map((r) => r.invoiceId)),
  );
  const intermediateSaleOrigins =
    intermediateInvoiceIds.length > 0
      ? await tx
          .select({
            invoiceId: accountingEntries.invoiceId,
            salePeriod: sql<string>`DATE_FORMAT(MIN(${accountingEntries.entryDate}), '%Y-%m')`,
          })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.entryType, "SALE"),
              inArray(accountingEntries.invoiceId, intermediateInvoiceIds),
            ),
          )
          .groupBy(accountingEntries.invoiceId)
      : [];
  const intermediateOriginByInv = new Map<number, string>();
  for (const row of intermediateSaleOrigins) {
    if (row.invoiceId != null && row.salePeriod) {
      const sp = String(row.salePeriod);
      if (sp < period) {
        intermediateOriginByInv.set(Number(row.invoiceId), sp);
      }
    }
  }

  const allOriginPeriodByInvoice = new Map<number, string>();
  for (const [invId, sp] of Array.from(intermediateOriginByInv.entries())) {
    allOriginPeriodByInvoice.set(invId, sp);
  }
  for (const [invId, sp] of Array.from(originPeriodByInvoice.entries())) {
    allOriginPeriodByInvoice.set(invId, sp);
  }

  // لخطط COLLECTED: حساب صافي البضاعة المحصّل فعلياً لكل فاتورة في شهر البيع الأصلي (للمرتجعات الوسيطة والحالية معاً)،
  // كي لا يُسترد أكثر مما حُصّل فعلاً على الفاتورة ولا يستهلك مرتجع فاتورة آجلة غير مدفوعة سقف الاسترداد!
  const originInvoices = Array.from(allOriginPeriodByInvoice.keys());
  const collectedMerchByInvoiceInOrigin = new Map<number, Decimal>();
  if (originInvoices.length > 0) {
    const invMetaRows = await tx
      .select({
        id: invoices.id,
        total: invoices.total,
        deliveryFee: invoices.deliveryFee,
      })
      .from(invoices)
      .where(inArray(invoices.id, originInvoices));
    const digRows = await tx
      .select({
        invoiceId: digitalSaleDetails.invoiceId,
        rev: sql<string>`COALESCE(SUM(${digitalSaleDetails.sellPriceSnapshot}), 0)`,
      })
      .from(digitalSaleDetails)
      .where(inArray(digitalSaleDetails.invoiceId, originInvoices))
      .groupBy(digitalSaleDetails.invoiceId);
    const lineRows = await tx
      .select({
        invoiceId: invoiceItems.invoiceId,
        allPaid: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 THEN ${invoiceItems.total} ELSE 0 END), 0)`,
        digCat: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 AND (${products.productType} IN ('DIGITAL_CARD', 'DIGITAL') OR EXISTS (SELECT 1 FROM \`digitalSaleDetails\` dsd WHERE dsd.\`invoiceItemId\` = ${invoiceItems.id})) THEN ${invoiceItems.total} ELSE 0 END), 0)`,
      })
      .from(invoiceItems)
      .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(invoiceItems.invoiceId, originInvoices))
      .groupBy(invoiceItems.invoiceId);
    const digByInv = new Map(digRows.map((r) => [Number(r.invoiceId), money(r.rev)]));
    const lineByInv = new Map(
      lineRows.map((r) => [
        Number(r.invoiceId),
        { allPaid: money(r.allPaid), digCat: money(r.digCat) },
      ]),
    );
    const merchRatioByInv = new Map<number, Decimal>();
    for (const inv of invMetaRows) {
      const invId = Number(inv.id);
      const tot = money(inv.total ?? 0);
      const deliv = money(inv.deliveryFee ?? 0);
      const nonDeliv = tot.gt(0)
        ? Decimal.max(0, tot.minus(deliv)).div(tot)
        : new Decimal(1);
      const lm = lineByInv.get(invId);
      const effDig = Decimal.max(lm?.digCat ?? new Decimal(0), digByInv.get(invId) ?? new Decimal(0));
      const allPaid = lm?.allPaid ?? new Decimal(0);
      const nonDig = effDig.lte(0)
        ? new Decimal(1)
        : allPaid.lte(0)
          ? new Decimal(0)
          : Decimal.max(0, allPaid.minus(effDig)).div(allPaid);
      merchRatioByInv.set(invId, nonDeliv.times(nonDig));
    }

    const earliestAllOriginStart = periodDateRange(
      Array.from(new Set(allOriginPeriodByInvoice.values())).sort()[0]!,
    ).from;

    const [dirRecs, allocRecs, remitRecs, depRecs] = await Promise.all([
      tx
        .select({
          invoiceId: receipts.invoiceId,
          direction: receipts.direction,
          amount: receipts.amount,
          period: sql<string>`DATE_FORMAT(${receipts.cashEventAt}, '%Y-%m')`,
        })
        .from(receipts)
        .where(
          and(
            inArray(receipts.invoiceId, originInvoices),
            eq(receipts.status, "COMPLETED"),
            eq(receipts.approvalStatus, "APPROVED"),
            sql`${receipts.cashEventAt} >= ${earliestAllOriginStart}`,
            sql`${receipts.cashEventAt} < ${from}`,
            sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'DLV-FEE-%'`,
            sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'CN-%'`,
            sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'CORR-REV-%'`,
            sql`NOT (${receipts.direction} = 'OUT' AND COALESCE(${receipts.internalNote}, '') LIKE 'SALE_CORRECTION_REVERSAL:%')`,
            sql`NOT EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
          ),
        ),
      tx
        .select({
          invoiceId: customerReceiptAllocations.invoiceId,
          amount: customerReceiptAllocations.amount,
          period: sql<string>`DATE_FORMAT(${receipts.cashEventAt}, '%Y-%m')`,
        })
        .from(customerReceiptAllocations)
        .innerJoin(
          customerReceiptSettlements,
          eq(customerReceiptSettlements.id, customerReceiptAllocations.settlementId),
        )
        .innerJoin(receipts, eq(receipts.id, customerReceiptSettlements.receiptId))
        .where(
          and(
            inArray(customerReceiptAllocations.invoiceId, originInvoices),
            eq(receipts.status, "COMPLETED"),
            eq(receipts.approvalStatus, "APPROVED"),
            eq(receipts.direction, "IN"),
            sql`${receipts.invoiceId} IS NULL`,
            sql`${receipts.cashEventAt} >= ${earliestAllOriginStart}`,
            sql`${receipts.cashEventAt} < ${from}`,
          ),
        ),
      tx
        .select({
          invoiceId: deliveryConsignments.invoiceId,
          codAmount: deliveryConsignments.codAmount,
          cashReceived: deliveryRemittanceLines.cashReceived,
          feeOffset: deliveryRemittanceLines.feeOffset,
          chargeCollected: sql<string>`COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp WHERE fcp.consignmentId = ${deliveryConsignments.id} AND fcp.kind = 'COURIER_COLLECTION'), 0)`,
          period: sql<string>`DATE_FORMAT(${deliveryRemittanceLines.createdAt}, '%Y-%m')`,
        })
        .from(deliveryRemittanceLines)
        .innerJoin(
          deliveryConsignments,
          eq(deliveryConsignments.id, deliveryRemittanceLines.consignmentId),
        )
        .where(
          and(
            inArray(deliveryConsignments.invoiceId, originInvoices),
            sql`${deliveryRemittanceLines.createdAt} >= ${earliestAllOriginStart}`,
            sql`${deliveryRemittanceLines.createdAt} < ${from}`,
          ),
        ),
      tx
        .select({
          invoiceId: sql<number>`CASE WHEN ${orderPayments.appliedKind} = 'INVOICE' THEN ${orderPayments.appliedId} ELSE ${workOrders.invoiceId} END`,
          amount: orderPayments.amount,
          parentPayId: orderPayments.parentPaymentId,
          period: sql<string>`DATE_FORMAT(${accountingEntries.entryDate}, '%Y-%m')`,
        })
        .from(orderPayments)
        .leftJoin(
          workOrders,
          and(
            eq(orderPayments.appliedKind, "WORKORDER"),
            eq(workOrders.id, orderPayments.appliedId),
          ),
        )
        .innerJoin(
          accountingEntries,
          and(
            sql`${accountingEntries.invoiceId} = CASE WHEN ${orderPayments.appliedKind} = 'INVOICE' THEN ${orderPayments.appliedId} ELSE ${workOrders.invoiceId} END`,
            eq(accountingEntries.entryType, "SALE"),
            sql`${accountingEntries.supplierId} IS NULL`,
          ),
        )
        .where(
          and(
            eq(orderPayments.kind, "APPLICATION"),
            sql`${orderPayments.appliedKind} IN ('INVOICE', 'WORKORDER')`,
            sql`CASE WHEN ${orderPayments.appliedKind} = 'INVOICE' THEN ${orderPayments.appliedId} ELSE ${workOrders.invoiceId} END IN (${sql.join(originInvoices.map((id) => sql`${id}`), sql`, `)})`,
            sql`${accountingEntries.entryDate} >= ${earliestAllOriginStart}`,
            sql`${accountingEntries.entryDate} < ${from}`,
          ),
        ),
    ]);

    const rawGrossByInv = new Map<number, Decimal>();
    const addRaw = (invId: number, p: string, delta: Decimal) => {
      if (allOriginPeriodByInvoice.get(invId) !== p) return;
      rawGrossByInv.set(invId, (rawGrossByInv.get(invId) ?? new Decimal(0)).plus(delta));
    };
    for (const r of dirRecs) {
      if (r.invoiceId == null) continue;
      const amt = money(r.amount);
      addRaw(Number(r.invoiceId), String(r.period), r.direction === "OUT" ? amt.neg() : amt);
    }
    for (const r of allocRecs) {
      addRaw(Number(r.invoiceId), String(r.period), money(r.amount));
    }
    for (const r of remitRecs) {
      if (r.invoiceId == null) continue;
      // Exclude uncollected courier shortfallAmount and prorate extra-charge collections on partial remittances
      const codD = money(r.codAmount ?? 0);
      const ratio = codD.gt(0)
        ? Decimal.max(0, codD.minus(money(r.chargeCollected ?? 0))).div(codD)
        : new Decimal(1);
      const grossAmt = round2(money(r.cashReceived).plus(money(r.feeOffset)).times(ratio));
      if (grossAmt.gt(0)) addRaw(Number(r.invoiceId), String(r.period), grossAmt);
    }
    for (const r of depRecs) {
      if (r.invoiceId == null) continue;
      // Avoid double-counting if direct receipt on same invoice in same originPeriod already counted
      const invId = Number(r.invoiceId);
      const hasSameDirect = dirRecs.some(
        (dr) => Number(dr.invoiceId) === invId && dr.direction === "IN" && String(dr.period) === String(r.period),
      );
      if (!hasSameDirect) {
        addRaw(invId, String(r.period), money(r.amount));
      }
    }
    for (const [invId, rawAmt] of Array.from(rawGrossByInv.entries())) {
      const ratio = merchRatioByInv.get(invId) ?? new Decimal(1);
      collectedMerchByInvoiceInOrigin.set(
        invId,
        Decimal.max(0, round2(rawAmt.times(ratio))),
      );
    }
  }

  // تتبّع السقف المحصّل المستهلك لكل (sellerId|invoiceId) عبر الأشهر الوسيطة ثم الشهر الحالي
  const consumedCollectedCapBySellerInv = new Map<string, Decimal>();
  const priorPostOriginReturns = new Map<string, Decimal>();
  const priorPostOriginCollectedReturns = new Map<string, Decimal>();
  const priorPostOriginProfitReturns = new Map<string, Decimal>();
  for (const ir of intermediateReturnsRaw) {
    const sPeriod = intermediateOriginByInv.get(ir.invoiceId);
    if (!sPeriod || ir.returnPeriod <= sPeriod || ir.returnPeriod >= period) {
      continue;
    }
    const key = `${ir.sellerId}|${sPeriod}`;
    priorPostOriginReturns.set(
      key,
      round2((priorPostOriginReturns.get(key) ?? new Decimal(0)).plus(ir.returnBase)),
    );
    if (!ir.isBadDebtWriteOff) {
      const capKey = `${ir.sellerId}|${ir.invoiceId}`;
      const invCap = round2(
        (collectedMerchByInvoiceInOrigin.get(ir.invoiceId) ?? new Decimal(0)).times(
          ir.shareRatio,
        ),
      );
      const prevConsumed = consumedCollectedCapBySellerInv.get(capKey) ?? new Decimal(0);
      const remCap = Decimal.max(0, round2(invCap.minus(prevConsumed)));
      const boundedIrCollected = Decimal.min(ir.returnBase, remCap);
      consumedCollectedCapBySellerInv.set(
        capKey,
        round2(prevConsumed.plus(boundedIrCollected)),
      );
      priorPostOriginCollectedReturns.set(
        key,
        round2(
          (priorPostOriginCollectedReturns.get(key) ?? new Decimal(0)).plus(
            boundedIrCollected,
          ),
        ),
      );
    }
    const profitDelta = ir.isBadDebtWriteOff
      ? ir.returnBase
      : Decimal.max(0, round2(ir.returnBase.minus(ir.returnCostBase)));
    priorPostOriginProfitReturns.set(
      key,
      round2((priorPostOriginProfitReturns.get(key) ?? new Decimal(0)).plus(profitDelta)),
    );
  }

  // تجميع مرتجعات وشطب ديون الشهر الحالي حسب (sellerUserId, originPeriod)
  const currentBySellerAndOrigin = new Map<
    string,
    {
      sellerId: number;
      originPeriod: string;
      returnBase: Decimal;
      collectedReturnBase: Decimal;
      returnProfitBase: Decimal;
      badDebtBase: Decimal;
      fullVoidEligibleShare: Decimal;
      voidedWorkOrderCount: number;
      voidedOnlineOrderCount: number;
      invoiceIds: number[];
    }
  >();
  for (const ret of currentReturns) {
    const originPeriod = originPeriodByInvoice.get(ret.invoiceId);
    if (!originPeriod) continue;
    const key = `${ret.sellerId}|${originPeriod}`;
    const prev = currentBySellerAndOrigin.get(key) ?? {
      sellerId: ret.sellerId,
      originPeriod,
      returnBase: new Decimal(0),
      collectedReturnBase: new Decimal(0),
      returnProfitBase: new Decimal(0),
      badDebtBase: new Decimal(0),
      fullVoidEligibleShare: new Decimal(0),
      voidedWorkOrderCount: 0,
      voidedOnlineOrderCount: 0,
      invoiceIds: [],
    };
    if (ret.isBadDebtWriteOff) {
      prev.badDebtBase = round2(prev.badDebtBase.plus(ret.returnBase));
    } else {
      prev.returnBase = round2(prev.returnBase.plus(ret.returnBase));
      const capKey = `${ret.sellerId}|${ret.invoiceId}`;
      const invCollectedCap = round2(
        (collectedMerchByInvoiceInOrigin.get(ret.invoiceId) ?? new Decimal(0)).times(
          ret.shareRatio,
        ),
      );
      const prevConsumed = consumedCollectedCapBySellerInv.get(capKey) ?? new Decimal(0);
      const remCap = Decimal.max(0, round2(invCollectedCap.minus(prevConsumed)));
      const boundedCollectedRet = Decimal.min(ret.returnBase, remCap);
      consumedCollectedCapBySellerInv.set(
        capKey,
        round2(prevConsumed.plus(boundedCollectedRet)),
      );
      prev.collectedReturnBase = round2(
        prev.collectedReturnBase.plus(boundedCollectedRet),
      );
      prev.returnProfitBase = round2(
        prev.returnProfitBase.plus(Decimal.max(0, round2(ret.returnBase.minus(ret.returnCostBase)))),
      );
      if (ret.isFullVoid && !prev.invoiceIds.includes(ret.invoiceId)) {
        prev.fullVoidEligibleShare = round2(prev.fullVoidEligibleShare.plus(ret.shareRatio));
      }
    }
    if (ret.fullVoidSourceType === "WORKORDER" && ret.role !== "TECHNICIAN") {
      prev.voidedWorkOrderCount++;
    } else if (ret.fullVoidSourceType === "ONLINE" && ret.role === "FULFILLER") {
      prev.voidedOnlineOrderCount++;
    }
    if (!prev.invoiceIds.includes(ret.invoiceId)) {
      prev.invoiceIds.push(ret.invoiceId);
    }
    currentBySellerAndOrigin.set(key, prev);
  }
  if (currentBySellerAndOrigin.size === 0) {
    return { extraEligible: [], clawbackByEmployee: new Map() };
  }

  const originPeriods = Array.from(
    new Set(Array.from(currentBySellerAndOrigin.values()).map((v) => v.originPeriod)),
  ).sort();
  const sellerUserIds = Array.from(
    new Set(Array.from(currentBySellerAndOrigin.values()).map((v) => v.sellerId)),
  );

  // جلب أسطر العمولات المعتمدة في الأشهر الأصلية M1
  const approvedOriginLines = await tx
    .select({
      lineId: commissionRunLines.id,
      runId: commissionRunLines.runId,
      period: commissionRuns.period,
      employeeId: commissionRunLines.employeeId,
      userId: commissionRunLines.userId,
      lineBranchId: commissionRunLines.branchId,
      empBranchId: employees.branchId,
      effectiveBase: commissionRunLines.effectiveBase,
      targetAmount: commissionRunLines.targetAmount,
      planId: commissionRunLines.planId,
      commissionAmount: commissionRunLines.commissionAmount,
      detail: commissionRunLines.detail,
    })
    .from(commissionRunLines)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
    .innerJoin(employees, eq(employees.id, commissionRunLines.employeeId))
    .where(
      and(
        eq(commissionRuns.status, "approved"),
        inArray(commissionRuns.period, originPeriods),
        inArray(commissionRunLines.userId, sellerUserIds),
      ),
    );

  if (approvedOriginLines.length === 0) {
    return { extraEligible: [], clawbackByEmployee: new Map() };
  }

  const neededPlanIds = Array.from(
    new Set(approvedOriginLines.map((l) => Number(l.planId))),
  ).filter((pid) => !loadedPlans?.has(pid));
  const extraPlans =
    neededPlanIds.length > 0 ? await loadPlans(tx, neededPlanIds) : new Map<number, PlanWithTiers>();
  const allPlans = new Map<number, PlanWithTiers>([
    ...(loadedPlans ? Array.from(loadedPlans.entries()) : []),
    ...Array.from(extraPlans.entries()),
  ]);

  const clawbackByEmployee = new Map<number, EmployeeHistoricalClawback>();
  const extraEligibleByEmp = new Map<number, EligibleWithClawbackFlag>();

  for (const origLine of approvedOriginLines) {
    const key = `${Number(origLine.userId)}|${origLine.period}`;
    const currentRet = currentBySellerAndOrigin.get(key);
    if (!currentRet) continue;

    const effectiveBranchId =
      origLine.empBranchId != null
        ? Number(origLine.empBranchId)
        : origLine.lineBranchId != null
          ? Number(origLine.lineBranchId)
          : null;
    if (scopedBranchId != null && effectiveBranchId !== scopedBranchId) {
      continue;
    }

    const detailObj =
      origLine.detail && typeof origLine.detail === "object"
        ? (origLine.detail as {
            tierCommission?: string;
            planName?: string;
            planBasis?: "NET_SALES" | "COLLECTED" | "PROFIT";
            tierMode?: "TARGET_PCT" | "AMOUNT_SLAB";
            perInvoiceCommission?: string | number;
            perInvoiceFixedAmount?: string | number;
            perInvoiceMinNetAmount?: string | number;
            workOrderCount?: number;
            fulfilledOrderCount?: number;
            activityBounties?: {
              workOrderBounty?: string;
              fulfillerBounty?: string;
              totalBounties?: string;
            };
            planTiers?: Array<{
              sort: number;
              threshold: string | number;
              ratePct: string | number;
              fixedBonus?: string | number;
            }>;
          })
        : null;
    const originBasis = detailObj?.planBasis ?? "NET_SALES";
    // شطب الديون المعدومة يخصّ خطط NET_SALES وPROFIT فقط، ولخطط PROFIT نخصم ربح المرتجع لا إجمالي إيراده
    const effectiveCurrentReturnBase =
      originBasis === "COLLECTED"
        ? currentRet.collectedReturnBase
        : originBasis === "PROFIT"
          ? round2(currentRet.returnProfitBase.plus(currentRet.badDebtBase))
          : round2(currentRet.returnBase.plus(currentRet.badDebtBase));
    if (effectiveCurrentReturnBase.lte(0) && currentRet.voidedWorkOrderCount === 0 && currentRet.voidedOnlineOrderCount === 0) {
      continue;
    }

    const origTierCommission =
      detailObj?.tierCommission != null
        ? money(detailObj.tierCommission)
        : money(origLine.commissionAmount);
    const origPerInvoiceCommission = money(detailObj?.perInvoiceCommission ?? 0);
    const origActivityBounties = detailObj?.activityBounties;
    const origWoBounty = money(origActivityBounties?.workOrderBounty ?? 0);
    const origFoBounty = money(origActivityBounties?.fulfillerBounty ?? 0);

    // إذا لم يُمنح البائع أي عمولة شريحة أو عمولة فاتورة أو حافز نشاط في الشهر الأصلي، يبقى المرتجع في الترحيل السالب العادي
    if (
      origTierCommission.lte(0) &&
      origPerInvoiceCommission.lte(0) &&
      origWoBounty.lte(0) &&
      origFoBounty.lte(0)
    ) {
      continue;
    }

    const snapshottedPlan: PlanWithTiers | undefined =
      Array.isArray(detailObj?.planTiers) &&
      detailObj.planTiers.length > 0 &&
      (detailObj.tierMode === "TARGET_PCT" || detailObj.tierMode === "AMOUNT_SLAB")
        ? {
            id: Number(origLine.planId),
            name: String(detailObj.planName ?? ""),
            basis: originBasis,
            tierMode: detailObj.tierMode,
            perInvoiceFixedAmount: money(detailObj.perInvoiceFixedAmount ?? 0),
            perInvoiceMinNetAmount: money(detailObj.perInvoiceMinNetAmount ?? 0),
            bountyPerWorkOrder: new Decimal(0),
            bountyPerOnlineOrder: new Decimal(0),
            cashierBalancingAllowance: new Decimal(0),
            cashierDisqualificationThreshold: new Decimal(5000),
            tiers: [...detailObj.planTiers]
              .map((t) => ({
                sort: Number(t.sort),
                threshold: money(t.threshold),
                ratePct: new Decimal(t.ratePct ?? 0),
                fixedBonus: money(t.fixedBonus ?? 0),
              }))
              .sort((a, b) => a.sort - b.sort),
          }
        : undefined;
    const plan = snapshottedPlan ?? allPlans.get(Number(origLine.planId));
    if (!plan) continue;

    const priorRet =
      originBasis === "COLLECTED"
        ? (priorPostOriginCollectedReturns.get(key) ?? new Decimal(0))
        : originBasis === "PROFIT"
          ? (priorPostOriginProfitReturns.get(key) ?? new Decimal(0))
          : (priorPostOriginReturns.get(key) ?? new Decimal(0));
    const origEffBase = money(origLine.effectiveBase);
    const origTarget =
      origLine.targetAmount != null ? money(origLine.targetAmount) : null;

    const baseBefore = Decimal.max(0, round2(origEffBase.minus(priorRet)));
    const baseAfter = Decimal.max(
      0,
      round2(baseBefore.minus(effectiveCurrentReturnBase)),
    );

    const achBefore =
      origTarget && origTarget.gt(0)
        ? round2(baseBefore.div(origTarget).times(100))
        : null;
    const achAfter =
      origTarget && origTarget.gt(0)
        ? round2(baseAfter.div(origTarget).times(100))
        : null;

    const commBefore = origTierCommission.gt(0)
      ? Decimal.min(
          origTierCommission,
          applyPlanTier(plan, baseBefore, achBefore).commission,
        )
      : new Decimal(0);
    const commAfter = origTierCommission.gt(0)
      ? Decimal.min(
          commBefore,
          applyPlanTier(plan, baseAfter, achAfter).commission,
        )
      : new Decimal(0);

    // استرداد حوافز الأنشطة (activityBounties) عند عكس/إلغاء أمر شغل أو طلب متجر من شهر معتمد سابق
    let bountyClawback = new Decimal(0);
    if (currentRet.voidedWorkOrderCount > 0 && origWoBounty.gt(0) && (detailObj?.workOrderCount ?? 0) > 0) {
      const unitWoBounty = origWoBounty.div(detailObj!.workOrderCount!);
      bountyClawback = bountyClawback.plus(
        Decimal.min(origWoBounty, round2(unitWoBounty.times(currentRet.voidedWorkOrderCount))),
      );
    }
    if (currentRet.voidedOnlineOrderCount > 0 && origFoBounty.gt(0) && (detailObj?.fulfilledOrderCount ?? 0) > 0) {
      const unitFoBounty = origFoBounty.div(detailObj!.fulfilledOrderCount!);
      bountyClawback = bountyClawback.plus(
        Decimal.min(origFoBounty, round2(unitFoBounty.times(currentRet.voidedOnlineOrderCount))),
      );
    }

    let perInvoiceClawback = new Decimal(0);
    const perInvRate = money(detailObj?.perInvoiceFixedAmount ?? plan.perInvoiceFixedAmount ?? 0);
    if (
      origPerInvoiceCommission.gt(0) &&
      perInvRate.gt(0) &&
      currentRet.fullVoidEligibleShare.gt(0)
    ) {
      perInvoiceClawback = Decimal.min(
        origPerInvoiceCommission,
        round2(currentRet.fullVoidEligibleShare.times(perInvRate)),
      );
    }

    const rawClawbackDelta = Decimal.max(
      0,
      round2(commBefore.minus(commAfter).plus(bountyClawback).plus(perInvoiceClawback)),
    );
    const maxOriginLineAward = Decimal.max(0, round2(money(origLine.commissionAmount)));
    const clawbackDelta = Decimal.min(maxOriginLineAward, rawClawbackDelta);

    const empId = Number(origLine.employeeId);
    const existingEntry = clawbackByEmployee.get(empId) ?? {
      employeeId: empId,
      userId: Number(origLine.userId),
      clawedReturnBase: new Decimal(0),
      clawedBadDebtBase: new Decimal(0),
      clawbackCommission: new Decimal(0),
      breakdown: [],
    };
    const appliedReturnBaseForDedupe =
      originBasis === "COLLECTED"
        ? currentRet.collectedReturnBase
        : currentRet.returnBase;
    existingEntry.clawedReturnBase = round2(
      existingEntry.clawedReturnBase.plus(appliedReturnBaseForDedupe),
    );
    if (originBasis !== "COLLECTED") {
      existingEntry.clawedBadDebtBase = round2(
        existingEntry.clawedBadDebtBase.plus(currentRet.badDebtBase),
      );
    }
    existingEntry.clawbackCommission = round2(
      existingEntry.clawbackCommission.plus(clawbackDelta),
    );
    existingEntry.breakdown.push({
      originPeriod: origLine.period,
      originRunId: Number(origLine.runId),
      originLineId: Number(origLine.lineId),
      returnedBaseInPeriod: toDbMoney(effectiveCurrentReturnBase),
      priorReturnedBase: toDbMoney(priorRet),
      commissionBefore: toDbMoney(commBefore),
      commissionAfter: toDbMoney(commAfter),
      clawbackDelta: toDbMoney(clawbackDelta),
    });
    clawbackByEmployee.set(empId, existingEntry);

    if (!existingEligibleIds.has(empId) && !extraEligibleByEmp.has(empId)) {
      extraEligibleByEmp.set(empId, {
        employeeId: empId,
        userId: Number(origLine.userId),
        branchId: effectiveBranchId,
        planId: Number(origLine.planId),
        clawbackOnly: true,
      });
    }
  }

  return {
    extraEligible: Array.from(extraEligibleByEmp.values()).sort(
      (a, b) => a.employeeId - b.employeeId,
    ),
    clawbackByEmployee,
  };
}

/**
 * C-05 & Ruling #1: عند اعتماد تشغيلة العمولات، يُحوَّل أي صافي عمولة سالب على السطر إلى:
 * 1) قيد محاسبي متوازن `ADJUST` (`Dr EMPLOYEE_ADVANCES / Cr SALARIES`) ببصمة `COMMISSION_CLAWBACK:<runId>:<lineId>`.
 * 2) ذمة `OTHER_DEDUCTION` نشطة في `employeeAdvances` (`sourceEntryId` مرتبط بالقيد) تُخصم في المستوى 5.
 * 3) مزامنة فورية لأي مسودة مسيّر رواتب مفتوحة لنفس الشهر عبر `recomputeDraftPayrollItemTx`.
 */
export async function materializeCommissionClawbacksTx(
  tx: Tx,
  params: {
    runId: number;
    period: string;
    negativeLines: Array<{
      id: number;
      employeeId: number;
      branchId: number | null;
      commissionAmount: string;
    }>;
    empBranchById: ReadonlyMap<number, number | null>;
    actorUserId: number;
    runVersion?: number;
  },
): Promise<number[]> {
  const createdAdvanceIds: number[] = [];
  for (const line of params.negativeLines) {
    const clawbackAmount = round2(money(line.commissionAmount).abs());
    if (clawbackAmount.lte(0)) continue;

    const empId = Number(line.employeeId);
    const branchId = Number(
      line.branchId ?? params.empBranchById.get(empId) ?? 1,
    );
    const versionSuffix =
      params.runVersion != null && params.runVersion > 1
        ? `:V${params.runVersion}`
        : "";
    const dedupeKey = `COMMISSION_CLAWBACK:${params.runId}:${line.id}${versionSuffix}`;

    const postingSourceComponents: PostingSourceComponents = {
      roleDebits: { EMPLOYEE_ADVANCES: clawbackAmount },
      roleCredits: { SALARIES: clawbackAmount },
    };
    const postingIntent = createPostingIntent(
      "ADJUST_PAYROLL_ACCRUAL_REVERSAL",
      "ADJUST",
      [
        debitLine("EMPLOYEE_ADVANCES", clawbackAmount),
        creditLine("SALARIES", clawbackAmount),
      ],
      postingSourceComponents,
    );

    const entryId = await postEntry(tx, {
      entryType: "ADJUST",
      branchId,
      dedupeKey,
      amount: clawbackAmount.neg(),
      notes:
        `استرداد عمولة مبيعات مرتجعة (COMMISSION_CLAWBACK) — تشغيلة ${params.period} (#${params.runId} / سطر #${line.id})`.slice(
          0,
          255,
        ),
      createdBy: params.actorUserId,
      postingIntent,
      postingSourceComponents,
    });

    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: empId,
      branchId,
      amount: toDbMoney(clawbackAmount),
      remaining: toDbMoney(clawbackAmount),
      monthlyDeduction: toDbMoney(clawbackAmount),
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      receiptId: null,
      sourceEntryId: entryId ? Number(entryId) : null,
      note: `استرداد عمولة مبيعات مرتجعة (COMMISSION_CLAWBACK) — تشغيلة ${params.period} (#${params.runId} / سطر #${line.id})`.slice(
        0,
        250,
      ),
      createdBy: params.actorUserId,
    });
    createdAdvanceIds.push(extractInsertId(advRes));

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: empId,
      period: params.period,
    });
  }
  return createdAdvanceIds;
}
