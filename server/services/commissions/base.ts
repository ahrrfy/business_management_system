/* ============================================================================
 * كنسة وعاء العمولة الشهري — **مصدر الحقيقة الواحد** لصافي مبيعات وتحصيلات وأرباح كل بائع ومشارك.
 * تُستهلك من: شبكة الأهداف (فعليّ الشهر السابق)، محرّك التشغيلات (S3)،
 * ولوحة الإنجاز/«أدائي» الحيّتين (S5) — استعلامات مجمَّعة بلا N+1.
 *
 * القواعد المعمارية المحدثة (PR #4 — Milestone 4):
 *  - الإسناد متعدد الأدوار (Multi-Role Attribution): ربط اليسار بـ invoiceAttributions
 *    لقراءة المستفيد ونسبته (sharePct) بدقة متناهية.
 *  - التوافق الرجعي 100%: الفواتير السابقة لإنشاء invoiceAttributions تسقط بأمان
 *    إلى COALESCE(workOrders.createdBy, invoices.createdBy) بحصة 1.0000 (100%).
 *  - الاستبعاد التناسبي للكروت الرقمية والاشتراكات (R2-6): في الفاتورة المختلطة
 *    يُستبعد الجزء الرقمي بالتناسب مع خصم رأس الفاتورة، وتُحتسب بقية الأصناف كاملةً.
 *  - استبعاد أجرة التوصيل (deliveryFee) في البيع، واستبعاد DELIVERY_REVENUE المعكوسة
 *    فعلياً فقط في المرتجع حتى لا ينقص الوعاء أو يتضخم بالخطأ.
 *  - بضاعة الأمانة (PURCHASE_CONSIGNMENT): استخدام accountingEntries.cost (paidShare)
 *    وفصل عكس الأمانة (consigReturnReversal) بحيث لا تتولد مبيعات وهمية.
 *  - شطب الديون المعدومة (AR_BAD_DEBT_WRITEOFF): يُخصم من وعاء البائع الأصلي في NET_SALES وPROFIT.
 *  - الأسس الثلاثة: NET_SALES وCOLLECTED (من 4 مصادر نقدية غير متقاطعة) وPROFIT.
 *  - عمولة الفاتورة الواحدة (perInvoiceFixedAmount) ومؤشر التدقيق splitSuspectCount.
 * ========================================================================== */
import Decimal from "decimal.js";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  customerReceiptAllocations,
  customerReceiptSettlements,
  deliveryConsignments,
  deliveryRemittanceLines,
  digitalSaleDetails,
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
import { money, round2 } from "../money";
import { periodDateRange } from "./period";

export interface UserInvoiceShare {
  invoiceId: number;
  sourceType: string;
  customerId: number | null;
  invoiceDateMs: number;
  /** صافي الوعاء المؤهل للفاتورة (بعد استبعاد أجرة التوصيل والكروت الرقمية والمرتجعات) × 1 (على مستوى الفاتورة). */
  invoiceNetEligible: Decimal;
  /** حصة الموظف في الفاتورة (0..1). */
  sharePct: Decimal;
  /** هل للموظف دور فني أو استقبال أو مجهّز على هذه الفاتورة. */
  roles: string[];
}

export interface UserMonthBase {
  /** Σ إيراد SALE غير الرقمي وغير التوصيلي المسند للمستخدم بعد تطبيق نسبة التوزيع (sharePct). */
  sales: Decimal;
  /** |Σ إيراد RETURN| غير الرقمي وغير التوصيلي (موجب) المخصوم من المستخدم بنسبة مساهمته الأصلية. */
  returns: Decimal;
  /** بضاعة الأمانة (ش٣): Σ حصص المودِعين المثبتة الموجبة — تُخصَم من الوعاء موزّعة بنسبة الإسناد. */
  consigDeduction: Decimal;
  /** عكس استحقاق الأمانة عند المرتجع (موجب — يُقاصّ ضد consigDeduction فقط ولا يصنع مبيعات وهمية). */
  consigReturnReversal: Decimal;
  /** الديون المعدومة المشطوبة (AR_BAD_DEBT_WRITEOFF) المسندة للمستخدم بنسبة مساهمته الأصلية. */
  badDebtWriteOffs: Decimal;
  /** إجمالي المحصّل النقدي/البطاقي الفعلي للفواتير في الشهر (أساس COLLECTED) بعد الاستبعاد التناسبي. */
  collectedAmount: Decimal;
  /** إجمالي المردودات النقدية الفعلية للعملاء في الشهر (أساس COLLECTED) بعد الاستبعاد التناسبي. */
  collectedRefunds: Decimal;
  /** صافي تكلفة البضاعة المملوكة (غير الرقمية) للمبيعات مطروحاً منها تكلفة المرتجعات (أساس PROFIT). */
  ownedCogs: Decimal;
  /** عدد فواتير/قيود البيع المسندة للمستخدم. */
  saleEntryCount: number;
  /** عدد قيود المرتجعات المخصومة من المستخدم. */
  returnEntryCount: number;
  /** عدد طلبات المتجر التي جهزها المستخدم (role = 'FULFILLER') لدعم حوافز التجهيز المقطوعة. */
  fulfilledOrderCount: number;
  /** عدد أوامر الشغل التي فتحها المستخدم كاستقبال لدعم حوافز الاستقبال المقطوعة. */
  workOrderCount: number;
  /** تفصيل الفواتير المؤهّلة لحساب عمولة الفاتورة الواحدة المقطوعة وفق الحد الأدنى لكل خطة. */
  invoiceShares: UserInvoiceShare[];
  /** مؤشر تدقيق (للمالك): عدد الفواتير المشتبه بتجزئتها (نفس العميل + نفس البائع خلال 10 دقائق). */
  splitSuspectCount: number;
}

/** حساب عدد الفواتير المشتبه بتجزئتها (نفس العميل ونفس البائع خلال 10 دقائق). */
export function countSplitSuspectInvoices(
  shares: ReadonlyArray<{ customerId: number | null; invoiceDateMs: number }>,
  windowMs = 10 * 60 * 1000,
): number {
  const byCustomer = new Map<number, number[]>();
  for (const s of shares) {
    if (s.customerId == null) continue;
    const list = byCustomer.get(s.customerId) ?? [];
    list.push(s.invoiceDateMs);
    byCustomer.set(s.customerId, list);
  }
  let suspects = 0;
  byCustomer.forEach((timestamps) => {
    if (timestamps.length < 2) return;
    timestamps.sort((a, b) => a - b);
    for (let i = 1; i < timestamps.length; i++) {
      if (timestamps[i]! - timestamps[i - 1]! <= windowMs) {
        suspects++;
      }
    }
  });
  return suspects;
}

/** حساب صافي الحصة المؤهلة للفواتير المقطوعة (perInvoiceFixedAmount) مع منع الجمع المزدوج مع حوافز النشاط. */
export function computeEligiblePerInvoiceShares(opts: {
  invoiceShares: ReadonlyArray<UserInvoiceShare>;
  minNetAmount: Decimal;
  hasWorkOrderBounty: boolean;
  hasOnlineOrderBounty: boolean;
}): { eligibleShareCount: Decimal; eligibleInvoiceCount: number } {
  let shareSum = new Decimal(0);
  let count = 0;
  for (const inv of opts.invoiceShares) {
    if (inv.invoiceNetEligible.lt(opts.minNetAmount)) continue;
    // منع الجمع المزدوج مع مكافأة أمر الشغل أو طلب المتجر على نفس sourceType
    if (opts.hasWorkOrderBounty && inv.sourceType === "WORKORDER") continue;
    if (opts.hasOnlineOrderBounty && inv.sourceType === "ONLINE") continue;
    const clampedShare = Decimal.min(1, Decimal.max(0, inv.sharePct));
    if (clampedShare.lte(0)) continue;
    shareSum = shareSum.plus(clampedShare);
    count++;
  }
  return {
    eligibleShareCount: shareSum.toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    eligibleInvoiceCount: count,
  };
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

  // تجميع بنود الكروت الرقمية والاشتراكات لكل فاتورة (لقطة بيع الكروت الرقمية + أصناف الكتالوج الرقمية)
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

  const isDigitalCatalogLineSql = sql`(
    ${products.productType} IN ('DIGITAL_CARD', 'DIGITAL')
    OR EXISTS (
      SELECT 1 FROM \`digitalSaleDetails\` dsd
      WHERE dsd.\`invoiceItemId\` = ${invoiceItems.id}
    )
  )`;

  // مجموع السطور المدفوعة في الفاتورة + الجزء الرقمي وتكلفته دون تكرار عند تعدد أرقام البطاقات للسطر الواحد
  const paidLineTotals = runner
    .select({
      invoiceId: invoiceItems.invoiceId,
      allPaidTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "allPaidTotal",
      ),
      digitalCatalogTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 AND ${isDigitalCatalogLineSql} THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "digitalCatalogTotal",
      ),
      digitalLineCost: sql<string>`COALESCE(SUM(CASE WHEN ${isDigitalCatalogLineSql} THEN COALESCE(${invoiceItems.lineCost}, 0) ELSE 0 END), 0)`.as(
        "digitalLineCost",
      ),
    })
    .from(invoiceItems)
    .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .groupBy(invoiceItems.invoiceId)
    .as("commissionPaidLineTotals");

  const effectiveDigitalRevenueSql = sql`GREATEST(
    COALESCE(${paidLineTotals.digitalCatalogTotal}, 0),
    COALESCE(${digitalSales.revenue}, 0)
  )`;

  // نسبة غير الرقمي في الفاتورة (توزّع خصم رأس الفاتورة تناسبياً بين الرقمي وغير الرقمي — R2-6)
  const nonDigitalRatioSql = sql`(
    CASE
      WHEN ${effectiveDigitalRevenueSql} <= 0 THEN 1
      WHEN COALESCE(${paidLineTotals.allPaidTotal}, 0) <= 0 THEN 0
      ELSE GREATEST(0, (COALESCE(${paidLineTotals.allPaidTotal}, 0) - ${effectiveDigitalRevenueSql}) / COALESCE(${paidLineTotals.allPaidTotal}, 0))
    END
  )`;

  // نسبة البضاعة غير التوصيلية من إجمالي الفاتورة (لتطبيقها على التحصيلات النقدية في COLLECTED)
  const nonDeliveryRatioSql = sql`(
    CASE
      WHEN COALESCE(${invoices.total}, 0) <= 0 THEN 1
      ELSE GREATEST(0, (COALESCE(${invoices.total}, 0) - COALESCE(${invoices.deliveryFee}, 0)) / COALESCE(${invoices.total}, 0))
    END
  )`;

  // ما عُكس فعلياً من DELIVERY_REVENUE في يومية قيد المرتجع (حتى لا نخصم أجرة توصيل لم تُردّ)
  const deliveryRevDebits = runner
    .select({
      entryId: journalEntries.entryId,
      deliveryRevDebit: sql<string>`COALESCE(SUM(${journalLines.debit}), 0)`.as(
        "deliveryRevDebit",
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
    .as("commissionDeliveryRevDebits");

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
  const sellerIdSql = sql<number | null>`COALESCE(
    ${invoiceAttributions.userId},
    CASE WHEN ${invoices.sourceType} = 'WORKORDER' THEN ${resolvedWorkOrderCreatorSql} END,
    ${invoices.createdBy}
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
  const consigShareExpr = sql`(CASE WHEN COALESCE(${accountingEntries.cost}, 0) <> 0 THEN ${accountingEntries.cost} ELSE ${accountingEntries.amount} END)`;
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
      sellerId: sellerIdSql.as("sellerId"),
      sales: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL
          THEN GREATEST(0, ${accountingEntries.revenue} - COALESCE(${invoices.deliveryFee}, 0)) * ${nonDigitalRatioSql} * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      returnsPos: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn}
          THEN GREATEST(0, ABS(${accountingEntries.revenue}) - ${effectiveDeliveryRevReturnSql}) * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      consigDeduction: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL AND ${isConsignment} AND ${consigShareExpr} > 0
          THEN ${consigShareExpr} * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      consigReturnReversal: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL AND ${isConsignment} AND ${consigShareExpr} < 0
          THEN ABS(${consigShareExpr}) * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      badDebtWriteOffs: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${isBadDebtWriteOff}
          THEN ABS(${accountingEntries.amount}) * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      ownedCogs: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL
          THEN GREATEST(0, COALESCE(${accountingEntries.cost}, 0) - COALESCE(${paidLineTotals.digitalLineCost}, 0)) * ${effectiveShare}
          WHEN ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn}
          THEN COALESCE(${accountingEntries.cost}, 0) * ${effectiveShare}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      saleEntryCount: sql<number>`SUM(CASE WHEN ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL THEN 1 ELSE 0 END)`,
      returnEntryCount: sql<number>`SUM(CASE WHEN ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL THEN 1 ELSE 0 END)`,
      fulfilledOrderCount: sql<number>`COUNT(DISTINCT
        CASE
          WHEN ${invoiceAttributions.role} = 'FULFILLER'
            AND ${accountingEntries.entryType} = 'SALE'
            AND ${accountingEntries.supplierId} IS NULL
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
      workOrderCount: sql<number>`COUNT(DISTINCT
        CASE
          WHEN (${invoiceAttributions.role} = 'RECEPTIONIST' OR (${invoices.sourceType} = 'WORKORDER' AND COALESCE(${invoiceAttributions.role}, '') <> 'TECHNICIAN'))
            AND ${accountingEntries.entryType} = 'SALE'
            AND ${accountingEntries.supplierId} IS NULL
            AND ${invoices.status} NOT IN ('RETURNED', 'CANCELLED', 'SUPERSEDED')
          THEN ${invoices.id}
        END
      )`,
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
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
        sql`(
          (${accountingEntries.entryType} IN ('SALE','RETURN') AND ${accountingEntries.supplierId} IS NULL)
          OR (${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL AND ${isConsignment})
          OR ${isBadDebtWriteOff}
        )`,
      ),
    )
    .groupBy(sql`sellerId`);

  const emptyBase = (): UserMonthBase => ({
    sales: new Decimal(0),
    returns: new Decimal(0),
    consigDeduction: new Decimal(0),
    consigReturnReversal: new Decimal(0),
    badDebtWriteOffs: new Decimal(0),
    collectedAmount: new Decimal(0),
    collectedRefunds: new Decimal(0),
    ownedCogs: new Decimal(0),
    saleEntryCount: 0,
    returnEntryCount: 0,
    fulfilledOrderCount: 0,
    workOrderCount: 0,
    invoiceShares: [],
    splitSuspectCount: 0,
  });

  const map = new Map<number, UserMonthBase>();
  for (const r of rows) {
    if (r.sellerId == null) continue;
    map.set(Number(r.sellerId), {
      sales: round2(money(r.sales)),
      returns: round2(money(r.returnsPos)),
      consigDeduction: Decimal.max(0, round2(money(r.consigDeduction).minus(money(r.consigReturnReversal)))),
      consigReturnReversal: round2(money(r.consigReturnReversal)),
      badDebtWriteOffs: round2(money(r.badDebtWriteOffs)),
      collectedAmount: new Decimal(0),
      collectedRefunds: new Decimal(0),
      ownedCogs: Decimal.max(0, round2(money(r.ownedCogs))),
      saleEntryCount: Number(r.saleEntryCount),
      returnEntryCount: Number(r.returnEntryCount),
      fulfilledOrderCount: Number(r.fulfilledOrderCount ?? 0),
      workOrderCount: Number(r.workOrderCount ?? 0),
      invoiceShares: [],
      splitSuspectCount: 0,
    });
  }

  // ٢) تفصيل الفواتير المؤهلة لحساب عمولة الفاتورة الواحدة المقطوعة ومؤشر التجزئة المشبوهة
  const perInvoiceRows = await runner
    .select({
      sellerId: sellerIdSql.as("invSellerId"),
      invoiceId: invoices.id,
      sourceType: invoices.sourceType,
      customerId: invoices.customerId,
      invoiceDate: invoices.invoiceDate,
      sharePct: sql<string>`CAST(${effectiveShare} AS CHAR)`,
      role: invoiceAttributions.role,
      saleEligible: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL
          THEN GREATEST(0, ${accountingEntries.revenue} - COALESCE(${invoices.deliveryFee}, 0)) * ${nonDigitalRatioSql}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      returnEligible: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn}
          THEN GREATEST(0, ABS(${accountingEntries.revenue}) - ${effectiveDeliveryRevReturnSql})
          ELSE 0
        END
      ), 0) AS CHAR)`,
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
        sql`${accountingEntries.entryType} IN ('SALE', 'RETURN')`,
        sql`${accountingEntries.supplierId} IS NULL`,
        sql`${accountingEntries.entryDate} >= ${from}`,
        sql`${accountingEntries.entryDate} < ${toExclusive}`,
        sql`${invoices.status} NOT IN ('CANCELLED', 'SUPERSEDED')`,
        sql`(
          ${invoices.correctionOfInvoiceId} IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM accountingEntries priorSale
            WHERE priorSale.invoiceId = ${invoices.correctionOfInvoiceId}
              AND priorSale.entryType = 'SALE'
              AND priorSale.supplierId IS NULL
              AND priorSale.entryDate < ${from}
          )
        )`,
        branchId != null ? eq(accountingEntries.branchId, branchId) : undefined,
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
      ),
    )
    .groupBy(
      sql`invSellerId`,
      invoices.id,
      invoices.sourceType,
      invoices.customerId,
      invoices.invoiceDate,
      invoiceAttributions.sharePct,
      invoiceAttributions.role,
    );

  const invoiceShareBySellerAndInv = new Map<string, UserInvoiceShare>();
  for (const r of perInvoiceRows) {
    if (r.sellerId == null) continue;
    const sellerId = Number(r.sellerId);
    const invId = Number(r.invoiceId);
    const saleElig = round2(money(r.saleEligible));
    if (saleElig.lte(0)) continue;
    const netElig = Decimal.max(0, round2(saleElig.minus(money(r.returnEligible))));
    const key = `${sellerId}:${invId}`;
    const existing = invoiceShareBySellerAndInv.get(key);
    const shareD = new Decimal(r.sharePct ?? 1);
    if (existing) {
      existing.sharePct = Decimal.min(1, existing.sharePct.plus(shareD));
      if (r.role && !existing.roles.includes(r.role)) existing.roles.push(r.role);
    } else {
      invoiceShareBySellerAndInv.set(key, {
        invoiceId: invId,
        sourceType: String(r.sourceType),
        customerId: r.customerId != null ? Number(r.customerId) : null,
        invoiceDateMs: r.invoiceDate instanceof Date ? r.invoiceDate.getTime() : Date.parse(String(r.invoiceDate)),
        invoiceNetEligible: netElig,
        sharePct: Decimal.min(1, Decimal.max(0, shareD)),
        roles: r.role ? [String(r.role)] : [],
      });
    }
  }
  invoiceShareBySellerAndInv.forEach((share, key) => {
    const sellerId = Number(key.split(":")[0]);
    const entry = map.get(sellerId) ?? emptyBase();
    entry.invoiceShares.push(share);
    map.set(sellerId, entry);
  });
  map.forEach((entry) => {
    entry.splitSuspectCount = countSplitSuspectInvoices(entry.invoiceShares);
  });

  // ٣) وعاء المحصّل الفعلي (COLLECTED) من المصادر الأربعة غير المتقاطعة + الردود الفعلية
  const directReceiptRows = await runner
    .select({
      sellerId: sellerIdSql.as("colSellerId"),
      collected: sql<string>`CAST(COALESCE(SUM(
        CASE WHEN ${receipts.direction} = 'IN'
          THEN ${receipts.amount} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
          ELSE 0 END
      ), 0) AS CHAR)`,
      refunded: sql<string>`CAST(COALESCE(SUM(
        CASE WHEN ${receipts.direction} = 'OUT'
          THEN ${receipts.amount} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
          ELSE 0 END
      ), 0) AS CHAR)`,
    })
    .from(receipts)
    .innerJoin(invoices, eq(invoices.id, receipts.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(invoiceAttributions, eq(invoiceAttributions.invoiceId, invoices.id))
    .leftJoin(woByDirectInvoice, eq(woByDirectInvoice.invoiceId, invoices.id))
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
        isNotNull(receipts.invoiceId),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        sql`${receipts.cashEventAt} >= ${from}`,
        sql`${receipts.cashEventAt} < ${toExclusive}`,
        sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'DLV-FEE-%'`,
        sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'CN-%'`,
        sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'CORR-REV-%'`,
        sql`NOT (${receipts.direction} = 'OUT' AND COALESCE(${receipts.internalNote}, '') LIKE 'SALE_CORRECTION_REVERSAL:%')`,
        sql`NOT EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
        branchId != null ? eq(receipts.branchId, branchId) : undefined,
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
      ),
    )
    .groupBy(sql`colSellerId`);

  for (const r of directReceiptRows) {
    if (r.sellerId == null) continue;
    const entry = map.get(Number(r.sellerId)) ?? emptyBase();
    entry.collectedAmount = round2(entry.collectedAmount.plus(money(r.collected)));
    entry.collectedRefunds = round2(entry.collectedRefunds.plus(money(r.refunded)));
    map.set(Number(r.sellerId), entry);
  }

  // المصدر ٢: تخصيصات سندات العملاء على فواتير (حيث سند التحصيل ليس مربوطاً مباشرةً بـ invoiceId لمنع الازدواج)
  const allocRows = await runner
    .select({
      sellerId: sellerIdSql.as("allocSellerId"),
      collected: sql<string>`CAST(COALESCE(SUM(
        ${customerReceiptAllocations.amount} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
      ), 0) AS CHAR)`,
    })
    .from(customerReceiptAllocations)
    .innerJoin(customerReceiptSettlements, eq(customerReceiptSettlements.id, customerReceiptAllocations.settlementId))
    .innerJoin(receipts, eq(receipts.id, customerReceiptSettlements.receiptId))
    .innerJoin(invoices, eq(invoices.id, customerReceiptAllocations.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(invoiceAttributions, eq(invoiceAttributions.invoiceId, invoices.id))
    .leftJoin(woByDirectInvoice, eq(woByDirectInvoice.invoiceId, invoices.id))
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
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        eq(receipts.direction, "IN"),
        sql`${receipts.invoiceId} IS NULL`,
        sql`${receipts.cashEventAt} >= ${from}`,
        sql`${receipts.cashEventAt} < ${toExclusive}`,
        branchId != null ? eq(receipts.branchId, branchId) : undefined,
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
      ),
    )
    .groupBy(sql`allocSellerId`);

  for (const r of allocRows) {
    if (r.sellerId == null) continue;
    const entry = map.get(Number(r.sellerId)) ?? emptyBase();
    entry.collectedAmount = round2(entry.collectedAmount.plus(money(r.collected)));
    map.set(Number(r.sellerId), entry);
  }

  // المصدر ٣: توريدات مندوبي وشركات التوصيل
  // cashReceived صافي بعد خصم feeOffset مسبقاً، أما grossApplied فقد يتضمن عجز مندوب غير محصّل (SHORTFALL_ASSIGNED)؛
  // لذا نستخدم (cashReceived + feeOffset) حصراً (النقد الفعلي المسلّم + أجرة التوصيل المستقطعة بالمقاصة)
  // مع استبعاد الأجور الإضافية (COURIER_COLLECTION) وغرامات شركة التوصيل ثم تطبيق nonDeliveryRatioSql مرة واحدة فقط!
  const remitChargeCollectedSql = sql`COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp WHERE fcp.consignmentId = ${deliveryConsignments.id} AND fcp.kind = 'COURIER_COLLECTION'), 0)`;
  const remitMerchRatioSql = sql`CASE WHEN COALESCE(${deliveryConsignments.codAmount}, 0) > 0 THEN GREATEST(0, COALESCE(${deliveryConsignments.codAmount}, 0) - ${remitChargeCollectedSql}) / COALESCE(${deliveryConsignments.codAmount}, 0) ELSE 1 END`;
  const remitGrossCustomerSql = sql`(COALESCE(${deliveryRemittanceLines.cashReceived}, 0) + COALESCE(${deliveryRemittanceLines.feeOffset}, 0)) * ${remitMerchRatioSql}`;
  const remitRows = await runner
    .select({
      sellerId: sellerIdSql.as("remitSellerId"),
      collected: sql<string>`CAST(COALESCE(SUM(
        ${remitGrossCustomerSql} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
      ), 0) AS CHAR)`,
    })
    .from(deliveryRemittanceLines)
    .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryRemittanceLines.consignmentId))
    .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(invoiceAttributions, eq(invoiceAttributions.invoiceId, invoices.id))
    .leftJoin(woByDirectInvoice, eq(woByDirectInvoice.invoiceId, invoices.id))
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
        isNotNull(deliveryConsignments.invoiceId),
        sql`${remitGrossCustomerSql} > 0`,
        sql`${deliveryRemittanceLines.createdAt} >= ${from}`,
        sql`${deliveryRemittanceLines.createdAt} < ${toExclusive}`,
        branchId != null ? eq(deliveryConsignments.branchId, branchId) : undefined,
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
      ),
    )
    .groupBy(sql`remitSellerId`);

  for (const r of remitRows) {
    if (r.sellerId == null) continue;
    const entry = map.get(Number(r.sellerId)) ?? emptyBase();
    entry.collectedAmount = round2(entry.collectedAmount.plus(money(r.collected)));
    map.set(Number(r.sellerId), entry);
  }

  // المصدر ٤: عرابين أوامر الشغل/المسودات المطبَّقة على الفاتورة بتاريخ قيد SALE (إذا لم يُحتسب إيصالها المباشر بالفعل في المصدر ١)
  const parentOrderPay = alias(orderPayments, "commissionParentOrderPay");
  const parentReceipt = alias(receipts, "commissionParentReceipt");
  const depositAppRows = await runner
    .select({
      sellerId: sellerIdSql.as("depSellerId"),
      collected: sql<string>`CAST(COALESCE(SUM(
        ${orderPayments.amount} * ${nonDeliveryRatioSql} * ${nonDigitalRatioSql} * ${effectiveShare}
      ), 0) AS CHAR)`,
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
      invoices,
      sql`${invoices.id} = CASE WHEN ${orderPayments.appliedKind} = 'INVOICE' THEN ${orderPayments.appliedId} ELSE ${workOrders.invoiceId} END`,
    )
    .innerJoin(
      accountingEntries,
      and(
        eq(accountingEntries.invoiceId, invoices.id),
        eq(accountingEntries.entryType, "SALE"),
        sql`${accountingEntries.supplierId} IS NULL`,
      ),
    )
    .leftJoin(parentOrderPay, eq(parentOrderPay.id, orderPayments.parentPaymentId))
    .leftJoin(parentReceipt, eq(parentReceipt.id, parentOrderPay.receiptId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(invoiceAttributions, eq(invoiceAttributions.invoiceId, invoices.id))
    .leftJoin(woByDirectInvoice, eq(woByDirectInvoice.invoiceId, invoices.id))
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
        eq(orderPayments.kind, "APPLICATION"),
        sql`${orderPayments.appliedKind} IN ('INVOICE', 'WORKORDER')`,
        sql`${accountingEntries.entryDate} >= ${from}`,
        sql`${accountingEntries.entryDate} < ${toExclusive}`,
        sql`(${parentReceipt.id} IS NULL OR ${parentReceipt.invoiceId} IS NULL OR ${parentReceipt.cashEventAt} < ${from} OR ${parentReceipt.cashEventAt} >= ${toExclusive})`,
        branchId != null ? eq(accountingEntries.branchId, branchId) : undefined,
        targetUserId != null ? sql`${sellerIdSql} = ${targetUserId}` : undefined,
      ),
    )
    .groupBy(sql`depSellerId`);

  for (const r of depositAppRows) {
    if (r.sellerId == null) continue;
    const entry = map.get(Number(r.sellerId)) ?? emptyBase();
    entry.collectedAmount = round2(entry.collectedAmount.plus(money(r.collected)));
    map.set(Number(r.sellerId), entry);
  }

  return map;
}

/** صافي الوعاء (مبيعات − مرتجعات) لمستخدم واحد — يعيد أصفاراً للخامل. */
export async function computeNetSalesForUser(
  runner: DB | Tx,
  userId: number,
  period: string,
  branchId?: number,
): Promise<UserMonthBase> {
  const all = await computeNetSalesByUser(runner, period, branchId, userId);
  return (
    all.get(userId) ?? {
      sales: new Decimal(0),
      returns: new Decimal(0),
      consigDeduction: new Decimal(0),
      consigReturnReversal: new Decimal(0),
      badDebtWriteOffs: new Decimal(0),
      collectedAmount: new Decimal(0),
      collectedRefunds: new Decimal(0),
      ownedCogs: new Decimal(0),
      saleEntryCount: 0,
      returnEntryCount: 0,
      fulfilledOrderCount: 0,
      workOrderCount: 0,
      invoiceShares: [],
      splitSuspectCount: 0,
    }
  );
}
