/* ============================================================================
 * كنسة وعاء العمولة الشهري — **مصدر الحقيقة الواحد** لصافي مبيعات كل بائع ومشارك.
 * تُستهلك من: شبكة الأهداف (فعليّ الشهر السابق)، محرّك التشغيلات (S3)،
 * ولوحة الإنجاز/«أدائي» الحيّتين (S5) — استعلام مجمَّع واحد، لا N+1.
 *
 * القواعد المعمارية المحدثة (Milestone 1):
 *  - الإسناد متعدد الأدوار (Multi-Role Attribution): ربط اليسار بـ invoiceAttributions
 *    لقراءة المستفيد ونسبته (sharePct) بدقة متناهية.
 *  - التوافق الرجعي 100%: الفواتير السابقة لإنشاء invoiceAttributions تسقط بأمان
 *    إلى COALESCE(workOrders.createdBy, invoices.createdBy) بحصة 1.0000 (100%).
 *  - المرتجع يتبع الفاتورة الأصلية: يُخصَم من المساهمين الأصليين بنفس نسب مساهمتهم الأصلية.
 *  - بضاعة الأمانة: تُقتطع حصة المودع من الوعاء بنفس نسبة مساهمة البائع/الكاشير.
 *  - الكروت الرقمية: صافي لقطات بنودها وحركات عكسها خارج الوعاء في نمطي تمويل المزوّد.
 *  - مجهزو طلبات المتجر وموظفو الاستقبال: احتساب عدادات التجهيز وأوامر الشغل لدعم
 *    الحوافز المقطوعة ومكافآت الـ SLA (مذكرة COORDINATION_STORE_ORDERS.md).
 * ========================================================================== */
import Decimal from "decimal.js";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  digitalSaleDetails,
  invoiceAttributions,
  invoiceItems,
  invoices,
  workOrderEvents,
  workOrders,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { money, round2 } from "../money";
import { periodDateRange } from "./period";

export interface UserMonthBase {
  /** Σ إيراد SALE غير الرقمي المسند للمستخدم بعد تطبيق نسبة التوزيع (sharePct). */
  sales: Decimal;
  /** |Σ إيراد RETURN| (موجب — القيود مخزّنة سالبة) المخصوم من المستخدم بنسبة مساهمته الأصلية. */
  returns: Decimal;
  /** بضاعة الأمانة (ش٣): Σ حصص المودِعين المثبتة (باستثناء استحقاق المزوّد الرقمي) — تُخصَم من
   *  الوعاء (قرار المالك ٤: العمولة على الهامش فقط) موزّعة بنفس نسبة الإسناد. */
  consigDeduction: Decimal;
  /** عدد فواتير/قيود البيع المسندة للمستخدم. */
  saleEntryCount: number;
  /** عدد قيود المرتجعات المخصومة من المستخدم. */
  returnEntryCount: number;
  /** عدد طلبات المتجر التي جهزها المستخدم (role = 'FULFILLER') لدعم حوافز التجهيز المقطوعة. */
  fulfilledOrderCount: number;
  /** عدد أوامر الشغل التي فتحها المستخدم كاستقبال لدعم حوافز الاستقبال المقطوعة. */
  workOrderCount: number;
}

/** صافي وعاء الشهر لكل بائع (users.id) — Map فارغة الشهرَ الخاملَ. */
export async function computeNetSalesByUser(
  runner: DB | Tx,
  period: string,
  branchId?: number,
  targetUserId?: number,
): Promise<Map<number, UserMonthBase>> {
  const { from, toExclusive } = periodDateRange(period);

  const effectiveShare = sql`COALESCE(${invoiceAttributions.sharePct}, 1)`;
  // Aggregate immutable net line snapshots before attribution: joining details
  // directly would multiply the invoice revenue and every participant's share.
  const digitalSales = runner
    .select({
      invoiceId: digitalSaleDetails.invoiceId,
      revenue: sql<string>`SUM(${digitalSaleDetails.sellPriceSnapshot})`.as(
        "digitalRevenue",
      ),
    })
    .from(digitalSaleDetails)
    .groupBy(digitalSaleDetails.invoiceId)
    .as("commissionDigitalSales");
  const woByDirectInvoice = runner
    .select({
      invoiceId: workOrders.invoiceId,
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "woDirectCreatedBy",
      ),
    })
    .from(workOrders)
    .where(isNotNull(workOrders.invoiceId))
    .groupBy(workOrders.invoiceId)
    .as("commissionWorkOrdersDirect");
  const woByItemInvoice = runner
    .select({
      invoiceId: invoiceItems.invoiceId,
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "woItemCreatedBy",
      ),
    })
    .from(invoiceItems)
    .innerJoin(workOrders, eq(workOrders.id, invoiceItems.workOrderId))
    .where(isNotNull(invoiceItems.workOrderId))
    .groupBy(invoiceItems.invoiceId)
    .as("commissionWorkOrdersByItem");
  const reversedEventInvoiceId = sql<number>`CAST(SUBSTRING_INDEX(${workOrderEvents.eventKey}, ':', -1) AS UNSIGNED)`;
  const woByReversedEvent = runner
    .select({
      invoiceId: reversedEventInvoiceId.as("revInvoiceId"),
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as(
        "woEventCreatedBy",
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
    .as("commissionWorkOrdersByEvent");
  const woBySourceId = alias(workOrders, "commissionWorkOrdersBySource");
  const resolvedWorkOrderCreatorSql = sql<number | null>`COALESCE(
    ${woByDirectInvoice.createdBy},
    ${woByItemInvoice.createdBy},
    ${woByReversedEvent.createdBy},
    ${woBySourceId.createdBy}
  )`;
  // Double entry can be OFF, leaving postingProfile NULL. Keep the established
  // legacy consignment fallback, but DIGITAL supplier accruals are never consignment.
  const isConsignment = sql`(${accountingEntries.postingProfile} = 'PURCHASE_CONSIGNMENT'
    OR (${accountingEntries.postingProfile} IS NULL
      AND COALESCE(${accountingEntries.dedupeKey}, '') NOT LIKE 'DIGITAL:%'
      AND (${accountingEntries.dedupeKey} REGEXP '^CONSIG:[0-9]+:[0-9]+$'
        OR ${accountingEntries.dedupeKey} LIKE 'CONSIG:DELIVERY_RETURN:%'
        OR (${accountingEntries.invoiceId} IS NOT NULL AND ${accountingEntries.purchaseOrderId} IS NULL)
        OR ${accountingEntries.notes} LIKE 'عكس استحقاق أمانة%'
        OR ${accountingEntries.notes} LIKE 'استحقاق تلف مرتجع أمانة%')))`;
  const isDigitalReturn = sql`(COALESCE(${accountingEntries.postingProfile}, '') = 'RETURN_SALE_DIGITAL'
    OR COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'DIGITAL:REV:%')`;

  const rows = await runner
    .select({
      sellerId: sql<number | null>`COALESCE(
        ${invoiceAttributions.userId},
        CASE WHEN ${invoices.sourceType} = 'WORKORDER' THEN ${resolvedWorkOrderCreatorSql} END,
        ${invoices.createdBy}
      )`.as("sellerId"),
      sales: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'SALE'
          THEN (${accountingEntries.revenue} - COALESCE(${digitalSales.revenue}, 0)) * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      returnsNeg: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'RETURN' AND NOT ${isDigitalReturn}
          THEN ${accountingEntries.revenue} * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      consigDeduction: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL AND ${isConsignment}
          THEN ${accountingEntries.amount} * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      saleEntryCount: sql<number>`SUM(CASE WHEN ${accountingEntries.entryType} = 'SALE' THEN 1 ELSE 0 END)`,
      returnEntryCount: sql<number>`SUM(CASE WHEN ${accountingEntries.entryType} = 'RETURN' THEN 1 ELSE 0 END)`,
      fulfilledOrderCount: sql<number>`COUNT(DISTINCT
        CASE
          WHEN ${invoiceAttributions.role} = 'FULFILLER'
            AND ${accountingEntries.entryType} = 'SALE'
            AND ${invoices.status} NOT IN ('CANCELLED', 'SUPERSEDED')
            AND (
              ${invoices.correctionOfInvoiceId} IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM accountingEntries priorSale
                WHERE priorSale.invoiceId = ${invoices.correctionOfInvoiceId}
                  AND priorSale.entryType = 'SALE'
                  AND priorSale.supplierId IS NULL
                  AND priorSale.entryDate < ${from}
              )
            )
          THEN ${invoices.id}
        END
      )`,
      workOrderCount: sql<number>`GREATEST(0, SUM(
        CASE
          WHEN (${invoiceAttributions.role} = 'RECEPTIONIST' OR ${invoices.sourceType} = 'WORKORDER')
            AND ${accountingEntries.entryType} = 'SALE'
          THEN 1
          WHEN (${invoiceAttributions.role} = 'RECEPTIONIST' OR ${invoices.sourceType} = 'WORKORDER')
            AND ${accountingEntries.entryType} = 'RETURN'
            AND ${invoices.status} IN ('RETURNED', 'CANCELLED', 'SUPERSEDED')
          THEN -1
          ELSE 0
        END
      ))`,
    })
    .from(accountingEntries)
    .innerJoin(invoices, eq(invoices.id, accountingEntries.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(
      invoiceAttributions,
      eq(invoiceAttributions.invoiceId, invoices.id),
    )
    .leftJoin(
      woByDirectInvoice,
      eq(woByDirectInvoice.invoiceId, invoices.id),
    )
    .leftJoin(woByItemInvoice, eq(woByItemInvoice.invoiceId, invoices.id))
    .leftJoin(woByReversedEvent, eq(woByReversedEvent.invoiceId, invoices.id))
    .leftJoin(
      woBySourceId,
      and(
        eq(invoices.sourceType, "WORKORDER"),
        sql`${invoices.sourceId} REGEXP '^WO-[0-9]+(:R[0-9]+)?$'`,
        eq(
          woBySourceId.id,
          sql`CAST(SUBSTRING_INDEX(SUBSTRING(${invoices.sourceId}, 4), ':', 1) AS UNSIGNED)`,
        ),
      ),
    )
    .where(
      and(
        isNotNull(accountingEntries.invoiceId),
        sql`${accountingEntries.entryDate} >= ${from}`,
        sql`${accountingEntries.entryDate} < ${toExclusive}`,
        branchId != null ? eq(accountingEntries.branchId, branchId) : undefined,
        targetUserId != null
          ? sql`COALESCE(
              ${invoiceAttributions.userId},
              CASE WHEN ${invoices.sourceType} = 'WORKORDER' THEN ${resolvedWorkOrderCreatorSql} END,
              ${invoices.createdBy}
            ) = ${targetUserId}`
          : undefined,
        // SALE/RETURN للبائع (supplierId فارغ)، أو قيد أمانة أُسنِد لفاتورته (PURCHASE بـsupplierId).
        sql`(
          (${accountingEntries.entryType} IN ('SALE','RETURN') AND ${accountingEntries.supplierId} IS NULL)
          OR (${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL AND ${isConsignment})
        )`,
      ),
    )
    .groupBy(sql`sellerId`);

  const map = new Map<number, UserMonthBase>();
  for (const r of rows) {
    if (r.sellerId == null) continue; // بائع غير قابل للإسناد — خارج الوعاء عمداً.
    map.set(Number(r.sellerId), {
      sales: round2(money(r.sales)),
      returns: round2(money(r.returnsNeg).neg()),
      consigDeduction: round2(money(r.consigDeduction)),
      saleEntryCount: Number(r.saleEntryCount),
      returnEntryCount: Number(r.returnEntryCount),
      fulfilledOrderCount: Number(r.fulfilledOrderCount ?? 0),
      workOrderCount: Number(r.workOrderCount ?? 0),
    });
  }
  return map;
}

/** صافي الوعاء (مبيعات − مرتجعات) لمستخدم واحد — يعيد أصفاراً للخامل. */
export async function computeNetSalesForUser(
  runner: DB | Tx,
  period: string,
  userId: number,
  branchId?: number,
): Promise<UserMonthBase> {
  const map = await computeNetSalesByUser(runner, period, branchId);
  return (
    map.get(userId) ?? {
      sales: money(0),
      returns: money(0),
      consigDeduction: money(0),
      saleEntryCount: 0,
      returnEntryCount: 0,
      fulfilledOrderCount: 0,
      workOrderCount: 0,
    }
  );
}
