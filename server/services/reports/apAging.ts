import { loadSupplierBookSourceClaims, supplierBookSourceClaimedSql } from "../purchase/supplierBookProjection";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  exchangeHouses,
  exchangeTransactions,
  goodsReceipts,
  journalEntries,
  journalLines,
  productVariants,
  products,
  purchaseOrderItems,
  purchaseOrders,
  receipts,
  suppliers,
  supplierBookSettlementSources,
  users,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, sumMoney, toDbMoney } from "../money";
import { nextDayStr, type StatementPeriod } from "./shared";
import {
  GRNI_SUPPLIER_INVOICE_FORWARD_REGEXP,
  GRNI_SUPPLIER_INVOICE_REVERSAL_REGEXP,
  isSupplierApLedgerEntrySql,
  isSupplierApRecognitionSql,
  supplierApEffectSql,
} from "../ledger/supplierApEffect";
import { classifyGrniApEntry } from "@shared/grniDedupe";
import { loadPurchaseSettlements, type PurchaseSettlementProjection } from "../purchase/settlementProjection";
import type {
  FinancialCellProvenancePayload,
  ProvenanceDocumentRef,
  ProvenanceMovementType,
  ProvenancePartyKind,
  ProvenanceSubItem,
} from "@shared/financialProvenance";
import { computeProvenanceReconciliation } from "@shared/financialProvenance";

const nonNegativeStatementMoney = (value: Decimal) => Decimal.max(value, 0);

/** أعمدة القيد بالاسم المستعار `ae` للاستعمال في استعلامات SQL الخام أدناه. */
const AE = {
  entryType: sql`ae.entryType`,
  amount: sql`ae.amount`,
  liabilityAccount: sql`ae.purchaseLiabilityAccount`,
  dedupeKey: sql`ae.dedupeKey`,
} as const;

/** أعمدة القيد كمراجع Drizzle للاستعمال في مُنشئ الاستعلام (getSupplierStatement). */
const ACCT = {
  entryType: accountingEntries.entryType,
  amount: accountingEntries.amount,
  liabilityAccount: accountingEntries.purchaseLiabilityAccount,
  dedupeKey: accountingEntries.dedupeKey,
} as const;

export function parseSupplierPaymentTermsDays(paymentTerms: string | null | undefined, fallbackDays = 7): number {
  if (!paymentTerms) return fallbackDays;
  const normalized = paymentTerms
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
  if (!normalized) return fallbackDays;
  if (/نقد|فوري|cash|cod/i.test(normalized)) return 0;
  const numMatch = normalized.match(/(\d{1,3})/);
  if (numMatch) {
    const days = Number(numMatch[1]);
    if (Number.isFinite(days) && days >= 0 && days <= 365) return days;
  }
  if (/شهر|month/i.test(normalized)) return 30;
  if (/اسبوع|أسبوع|week/i.test(normalized)) return 7;
  return fallbackDays;
}

export interface APAgingRow {
  supplierId: number;
  supplierName: string;
  phone: string | null;
  paymentTerms?: string | null;
  creditTermDays?: number;
  currentBalance: string;
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d91p: string;
  unpaidTotal: string;
  /** الفرق بين الرصيد الجاري والمجموع المُبوَّب (OPENING/شراء أصول خارج دلاء أوامر الشراء، مُوقَّع).
   *  ⇒ d0_30+d31_60+d61_90+d91p + unbucketed === currentBalance (يتّزن دائماً). */
  unbucketed: string;
  oldestPoDate: string | null;
}

/**
 * AP aging — buckets per supplier على أوامر الشراء المستحقّة.
 * DRAFT/SENT لم تُلتزَم مالياً ⇒ تُستبعد؛ CANCELLED تُستبعد؛
 * CONFIRMED/RECEIVED حيث total > paidAmount = مستحق.
 */
export async function getAPAging(
  opts: { branchId?: number; limit?: number | null } = {},
): Promise<APAgingRow[]> {
  const db = getDb();
  if (!db) return [];
  const branchFilter = opts.branchId
    ? sql`AND po.branchId = ${opts.branchId}`
    : sql``;
  const currentBalanceExpr = opts.branchId
    ? sql`MAX(COALESCE(sb.balance, 0))`
    : sql`MAX(s.currentBalance)`;
  const branchBalanceJoin = opts.branchId
    ? sql`LEFT JOIN (
        SELECT supId AS supplierId, SUM(bal) AS balance
        FROM (
          SELECT ae.supplierId AS supId,
            COALESCE(SUM(${supplierApEffectSql(AE)}), 0) AS bal
          FROM accountingEntries ae
          WHERE ae.supplierId IS NOT NULL AND ae.branchId = ${opts.branchId}
          GROUP BY ae.supplierId
          UNION ALL
          SELECT jl.supplierId AS supId,
            COALESCE(SUM(CAST(jl.credit AS DECIMAL(15,2)) - CAST(jl.debit AS DECIMAL(15,2))), 0) AS bal
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE jl.supplierId IS NOT NULL
            AND jl.role IN ('AP', 'ACCOUNTS_PAYABLE')
            AND je.status = 'POSTED'
            AND je.postingProfile = 'MANUAL_JOURNAL'
            AND COALESCE(jl.branchId, je.branchId) = ${opts.branchId}
          GROUP BY jl.supplierId
        ) t
        GROUP BY supId
      ) sb ON sb.supplierId = s.id`
    : sql``;
  // G13: نفس حارس LIMIT في AR aging — يمنع OOM عند نمو الموردين.
  const limit = Math.max(1, Math.min(opts.limit ?? 5000, 10000));
  // REP-03: مرساة «اليوم» = UTC_DATE() لا CURDATE() (نفس علّة AR aging أعلاه). orderDate عمود
  // timestamp مخزَّن بـUTC ⇒ DATEDIFF(UTC_DATE(), DATE(po.orderDate)) يحسب الفرق على أساس UTC
  // واحد فلا ينزاح الدلو يوماً عند حدّ اليوم. الحدود ثابتة.
  // #AP-aging (تدقيق التثبيت): سابقاً كان unpaid = GREATEST(po.total - po.paidAmount, 0) بلا تصافي
  // مرتجعات الشراء الائتمانية (بخلاف AR الذي يستعمل returnedTotal). purchaseOrders لا يحمل
  // returnedTotal، لكن accountingEntries يحمل قيود RETURN (سالبة) وPAYMENT_IN (استرداد نقدي).
  // net_credit_returned = |Σ RETURN| − Σ PAYMENT_IN لكل PO ⇒ CASH يصفَّر (0)، CREDIT يبقى موجباً.
  // ⛔ ولذلك **لا يُوصَل هذا التقرير بمسند «الرصيد المفتوح»** (`@shared/predicates/openBalance`):
  // ذاك مسند فاتورةٍ ثلاثيُّ الأعمدة (total − paidAmount − returnedTotal)، والمصدر هنا رصيدُ
  // دفتر الأستاذ لكلّ أمر (`gl.balance`) بعمودٍ واحد — لأنّ `purchaseOrders` بلا `returnedTotal`.
  // توحيدُهما شكلاً يُغيّر الرقم معنًى: يُعيد الاعتماد على `paidAmount` الاسميّ ويُسقط المرتجع
  // الائتمانيّ. والقصُّ عند الصفر يبقى صريحاً بـ`GREATEST(…, 0)` — نظيرُ `COLLECTIBLE` معنًى لا شكلاً.
  const rows = await db.execute(sql`
    SELECT
      s.id AS supplierId,
      s.name AS supplierName,
      COALESCE(NULLIF(s.whatsapp, ''), s.phone) AS phone,
      s.paymentTerms,
      CAST(${currentBalanceExpr} AS CHAR) AS currentBalance,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(gl.recognitionDate)) <= 30 THEN GREATEST(COALESCE(gl.balance, 0), 0) ELSE 0 END), 0) AS CHAR) AS d0_30,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(gl.recognitionDate)) BETWEEN 31 AND 60 THEN GREATEST(COALESCE(gl.balance, 0), 0) ELSE 0 END), 0) AS CHAR) AS d31_60,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(gl.recognitionDate)) BETWEEN 61 AND 90 THEN GREATEST(COALESCE(gl.balance, 0), 0) ELSE 0 END), 0) AS CHAR) AS d61_90,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(gl.recognitionDate)) > 90 THEN GREATEST(COALESCE(gl.balance, 0), 0) ELSE 0 END), 0) AS CHAR) AS d91p,
      CAST(COALESCE(SUM(GREATEST(COALESCE(gl.balance, 0), 0)), 0) AS CHAR) AS unpaidTotal,
      DATE_FORMAT(MIN(CASE WHEN COALESCE(gl.balance, 0) > 0 THEN gl.recognitionDate END), '%Y-%m-%d') AS oldestPoDate
    FROM suppliers s
    ${branchBalanceJoin}
    LEFT JOIN purchaseOrders po
      ON po.supplierId = s.id
      AND po.poStatus IN ('CONFIRMED', 'RECEIVED')
      ${branchFilter}
    LEFT JOIN (
      SELECT ae.purchaseOrderId,
        MIN(CASE WHEN ${isSupplierApRecognitionSql(AE)} THEN ae.entryDate END) AS recognitionDate,
        COALESCE(SUM(${supplierApEffectSql(AE, { includeOpening: false })}), 0) AS balance
      FROM accountingEntries ae
      WHERE ae.purchaseOrderId IS NOT NULL AND ae.supplierId IS NOT NULL
        AND ${isSupplierApLedgerEntrySql(AE, { includeOpening: false })}
      GROUP BY ae.purchaseOrderId
    ) gl ON gl.purchaseOrderId = po.id
    -- Disabling a supplier does not extinguish an outstanding payable or advance.
    GROUP BY s.id, s.name, s.whatsapp, s.phone, s.paymentTerms
    -- currentBalance <> 0 (لا > 0): يُظهر أيضاً الرصيد المدين للمورّد (دفعة مقدّمة «لنا عليه»/رصيد
    -- افتتاحيّ) فلا يختفي أيّ طرفٍ له رصيدٌ غير صفريّ من «الذمم». الموجب دائن، السالب مدين (unbucketed موقَّع).
    HAVING unpaidTotal > 0 OR currentBalance <> 0
    ORDER BY unpaidTotal DESC, currentBalance DESC
    ${opts.limit === null ? sql`` : sql`LIMIT ${limit}`}
  `);
  const data = (rows as any)[0] ?? rows;
  if (!Array.isArray(data)) return [];
  // Explicit BOOK targets supersede the old supplier-wide FIFO age estimate.
  // Ledger balances and movement totals remain unchanged; only invoice age attribution changes.
  const bookSupplierRows = data.length ? await db.selectDistinct({ supplierId: supplierBookSettlementSources.supplierId })
    .from(supplierBookSettlementSources).where(and(
      inArray(supplierBookSettlementSources.supplierId, data.map((row: any) => Number(row.supplierId))),
      opts.branchId == null ? undefined : eq(supplierBookSettlementSources.branchId, opts.branchId),
    )) : [];
  if (bookSupplierRows.length) {
    const orders = await db.select().from(purchaseOrders).where(and(
      inArray(purchaseOrders.supplierId, bookSupplierRows.map(row => Number(row.supplierId))),
      inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
      opts.branchId == null ? undefined : eq(purchaseOrders.branchId, opts.branchId),
    )).limit(20_001);
    if (orders.length > 20_000) throw new Error("BOOK aging order scope exceeds safe bound");
    const projections = await loadPurchaseSettlements(db, orders);
    const dates = orders.length ? await db.select({ poId: accountingEntries.purchaseOrderId,
      recognitionDate: sql<string>`DATE_FORMAT(MIN(CASE WHEN ${isSupplierApRecognitionSql(ACCT)} THEN ${accountingEntries.entryDate} END), '%Y-%m-%d')`,
      ageDays: sql<number>`DATEDIFF(UTC_DATE(), MIN(CASE WHEN ${isSupplierApRecognitionSql(ACCT)} THEN ${accountingEntries.entryDate} END))`,
    }).from(accountingEntries).where(inArray(accountingEntries.purchaseOrderId, orders.map(row => Number(row.id)))).groupBy(accountingEntries.purchaseOrderId) : [];
    const datesByPo = new Map(dates.map(row => [Number(row.poId), row]));
    const bookSupplierIds = new Set(bookSupplierRows.map(row => Number(row.supplierId)));
    const ordersBySupplier = new Map<number, typeof orders>();
    for (const order of orders) {
      const supplierOrders = ordersBySupplier.get(Number(order.supplierId)) ?? [];
      supplierOrders.push(order);
      ordersBySupplier.set(Number(order.supplierId), supplierOrders);
    }
    for (const row of data as any[]) {
      if (!bookSupplierIds.has(Number(row.supplierId))) continue;
      const totals = { d0_30: money(0), d31_60: money(0), d61_90: money(0), d91p: money(0) };
      let oldest: string | null = null;
      for (const order of ordersBySupplier.get(Number(row.supplierId)) ?? []) {
        const date = datesByPo.get(Number(order.id));
        if (!date?.recognitionDate) continue;
        const remaining = money(projections.get(Number(order.id))?.remainingAmountIqd);
        const key = Number(date.ageDays) <= 30 ? "d0_30" : Number(date.ageDays) <= 60 ? "d31_60" : Number(date.ageDays) <= 90 ? "d61_90" : "d91p";
        totals[key] = totals[key].plus(remaining);
        const day = String(date.recognitionDate).slice(0, 10);
        if (remaining.gt(0) && (oldest == null || day < oldest)) oldest = day;
      }
      Object.assign(row, Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, toDbMoney(value)])), {
        unpaidTotal: toDbMoney(sumMoney(Object.values(totals))), oldestPoDate: oldest,
      });
    }
  }
  return (data as any[])
    .map((r) => {
      const scopedBalance = money(r.currentBalance);
      let d0_30 = money(r.d0_30 || 0);
      let d31_60 = money(r.d31_60 || 0);
      let d61_90 = money(r.d61_90 || 0);
      let d91p = money(r.d91p || 0);
      const rawUnpaid = money(r.unpaidTotal || 0);

      // حارس المبدأ المحاسبي الجوهري (AP Aging):
      // إذا كان رصيد المورد صفراً أو سالباً (مديناً لنا)، فلا توجد ذمم دائنة مستحقة له
      if (scopedBalance.lte(0)) {
        return {
          ...(r as APAgingRow),
          currentBalance: toDbMoney(scopedBalance),
          d0_30: "0.00",
          d31_60: "0.00",
          d61_90: "0.00",
          d91p: "0.00",
          unpaidTotal: "0.00",
          unbucketed: toDbMoney(scopedBalance),
          oldestPoDate: null,
        };
      }

      // إذا كان إجمالي أوامر الشراء المفتوحة الخام يفوق الرصيد الفعلي الدائن:
      // الفارق يمثل سدادات غير مخصصة تخفض الذمم وفق قاعدة الأسبقية FIFO
      if (rawUnpaid.gt(scopedBalance)) {
        let unallocatedPayment = rawUnpaid.minus(scopedBalance);

        // تخفيض دلو >90
        const alloc91p = Decimal.min(d91p, unallocatedPayment);
        d91p = d91p.minus(alloc91p);
        unallocatedPayment = unallocatedPayment.minus(alloc91p);

        // تخفيض دلو 61-90
        if (unallocatedPayment.gt(0)) {
          const alloc61_90 = Decimal.min(d61_90, unallocatedPayment);
          d61_90 = d61_90.minus(alloc61_90);
          unallocatedPayment = unallocatedPayment.minus(alloc61_90);
        }

        // تخفيض دلو 31-60
        if (unallocatedPayment.gt(0)) {
          const alloc31_60 = Decimal.min(d31_60, unallocatedPayment);
          d31_60 = d31_60.minus(alloc31_60);
          unallocatedPayment = unallocatedPayment.minus(alloc31_60);
        }

        // تخفيض دلو 0-30
        if (unallocatedPayment.gt(0)) {
          const alloc0_30 = Decimal.min(d0_30, unallocatedPayment);
          d0_30 = d0_30.minus(alloc0_30);
          unallocatedPayment = unallocatedPayment.minus(alloc0_30);
        }

        const effectiveUnpaid = scopedBalance;
        return {
          ...(r as APAgingRow),
          currentBalance: toDbMoney(scopedBalance),
          d0_30: toDbMoney(d0_30),
          d31_60: toDbMoney(d31_60),
          d61_90: toDbMoney(d61_90),
          d91p: toDbMoney(d91p),
          unpaidTotal: toDbMoney(effectiveUnpaid),
          unbucketed: "0.00",
        };
      }

      const effectiveUnpaid = rawUnpaid;
      const unbucketed = scopedBalance.minus(effectiveUnpaid);

      const paymentTerms = r.paymentTerms ? String(r.paymentTerms) : null;
      return {
        ...(r as APAgingRow),
        paymentTerms,
        creditTermDays: parseSupplierPaymentTermsDays(paymentTerms, 7),
        currentBalance: toDbMoney(scopedBalance),
        d0_30: toDbMoney(d0_30),
        d31_60: toDbMoney(d31_60),
        d61_90: toDbMoney(d61_90),
        d91p: toDbMoney(d91p),
        unpaidTotal: toDbMoney(effectiveUnpaid),
        unbucketed: toDbMoney(unbucketed),
      };
    })
    .filter((r) => {
      return !(money(r.currentBalance).isZero() && money(r.unpaidTotal).isZero());
    });
}

export interface SupplierStatementLineItem {
  id: number;
  productId: number | null;
  variantId: number | null;
  productName: string;
  sku: string | null;
  quantity: string;
  unitPrice: string;
  discount: string;
  total: string;
}

export interface SupplierStatementPO {
  id: number;
  poNumber: string;
  orderDate: Date;
  expectedDeliveryDate: Date | null;
  total: string;
  periodTotal?: string;
  paidAmount: string;
  status: string;
  settlementType?: "CASH" | "CREDIT";
  agreedCurrency?: "IQD" | "USD";
  usdTotal?: string | null;
  settlement: PurchaseSettlementProjection;
  createdBy: number | null;
  createdByName: string | null;
  balanceBefore?: string;
  balanceAfter?: string;
  items?: SupplierStatementLineItem[];
  provenance?: FinancialCellProvenancePayload;
}

export interface SupplierStatementPayment {
  id: number;
  /** نوع القيد: PAYMENT_OUT دفعة مورد، PAYMENT_IN استرداد، RETURN مرتجع شراء (إشارة سالبة)، PURCHASE شراء أصل،
   *  MANUAL_JOURNAL قيد يدوي، أو ADJUST لأجور التنفيذ وفاتورة المورد GRNI. */
  entryType: string;
  /** لازمٌ لتمييز قيد GRNI (فاتورة مجمّعة +AP / عكسها −AP) عبر classifyGrniApEntry. */
  dedupeKey: string | null;
  purchaseOrderId: number | null;
  receiptId: number | null;
  amount: string;
  entryDate: Date;
  notes: string | null;
  voucherNumber: string | null;
  paymentMethod: string | null;
  referenceNumber: string | null;
  exchangeHouseId: number | null;
  exchangeHouseName: string | null;
  createdBy: number | null;
  createdByName: string | null;
  balanceBefore?: string;
  balanceAfter?: string;
  provenance?: FinancialCellProvenancePayload;
}

export interface SupplierStatementUnbilledReceipt {
  goodsReceiptId: number;
  receiptNumber: string;
  purchaseOrderId: number | null;
  poNumber: string | null;
  receivedAt: Date | null;
  totalAmount: string;
  notes: string | null;
}

export interface SupplierStatementResult {
  supplier: Pick<
    typeof suppliers.$inferSelect,
    | "id"
    | "name"
    | "phone"
    | "city"
    | "paymentTerms"
    | "currentBalance"
    | "currentBalanceUsd"
  >;
  purchaseOrders: SupplierStatementPO[];
  payments: SupplierStatementPayment[];
  /** أذونات استلام مخزني أُثبتت في المخزون مقابل GRNI لكن لم تُفوتر بعد إلى ذمة المورد AP. */
  unbilledReceipts?: SupplierStatementUnbilledReceipt[];
  ledger: {
    openingBeforeFrom: string;
    totalCredit: string;
    totalDebit: string;
    closingBalance: string;
  };
  summary: {
    totalPurchases: string;
    totalPaid: string;
    unpaid: string;
    currentBalance: string;
    /** الرصيد المُرحَّل: قيد OPENING المستورد + (مع from) مشتريات ملتزمة − دفعات قبل from. */
    openingBalance: string;
    openingBeforeFrom: string;
    /** دفعاتٌ للمورد غير مربوطةٍ بأمر شراءٍ بعينه — السبب الأشيَع لتباعد مجموع «المتبقّي» لكل
     *  الأوامر عن `unpaid`/`currentBalance` الحقيقيَّين. */
    unallocatedPayments: string;
    unallocatedCredit: string;
    /** أعمار الذمم لكل أمرٍ (منهجية getAPAging). `unbucketed` يُغلق الفرق مع currentBalance
     *  (رصيدٌ افتتاديّ مستورد/شراء أصلٍ يتيم) — الثابت: مجموع الدلاء + unbucketed === currentBalance. */
    aging: {
      d0_30: string;
      d31_60: string;
      d61_90: string;
      d91p: string;
      unbucketed: string;
    };
  };
}

/**
 * الرصيد المُرحَّل لمورد (AP، موجب = ندين له):
 *  - دائماً: مجموع قيود OPENING للمورد (الرصيد الافتتاحي المستورد).
 *  - مع from: + مشترياته الملتزمة قبل from (CONFIRMED/RECEIVED فقط — DRAFT/SENT/CANCELLED
 *    غير ملتزمة مالياً، كما في getAPAging/reconcile) − دفعات PAYMENT_OUT قبل from على entryDate.
 */
async function supplierOpeningBalance(
  supplierId: number,
  from?: string,
  branchId?: number,
  to?: string,
) {
  const db = getDb()!;
  const branchCond = branchId
    ? eq(accountingEntries.branchId, branchId)
    : undefined;
  // ب-١ (١٦/٨): نظير العميل — «الافتتاحيّ كما في تاريخ س» = مجموع قيود OPENING **حتى س**،
  // لأنّ التصحيح صار قيد فرقٍ مؤرَّخاً لا تعديلاً للأصل.
  // مع to وحده يبقى الافتتاح بذرةً واحدة، مقصورةً على نهاية اليوم المطلوب.
  const openBeforeTs = from ? `${from} 00:00:00` : to ? `${nextDayStr(to)} 00:00:00` : null;
  const openRow = await db
    .select({
      v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)`,
    })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "OPENING"),
        eq(accountingEntries.supplierId, supplierId),
        branchCond,
        openBeforeTs
          ? sql`${accountingEntries.entryDate} < ${openBeforeTs}`
          : undefined,
      ),
    );
  let opening = money(openRow[0]?.v ?? 0);
  if (!from) return opening;

  // صافي تأثير القيود قبل الفترة على AP (مرآة reconcileSupplierBalances):
  //   PAYMENT_OUT يطرح، PAYMENT_IN يضيف (استرداد من مورد)، RETURN.amount مخزَّن سالباً فيطرح المرتجع.
  // كان نظير العميل (customerOpeningBalance) يضمّ الاتجاهين بصحّة، بينما المورد كان PAYMENT_OUT فقط
  // ⇒ كشف حساب لا يتّزن عند استرداد من مورد أو مرتجع شراء.
  // كل PURCHASE موثّق قبل الفترة يدخل الرصيد المُرحّل، سواء ارتبط بأمر شراء أم كان شراء أصل
  // مستقلاً. لم نعد نجمع purchaseOrders.total هنا، لذلك إدراج القيد المرتبط لا يسبب ازدواجاً؛
  // كما أن branchCond وentryDate يجعلان المصدر دفتر الأستاذ ضمن الفرع والفترة المطلوبين.
  // EXCHANGE-SETTLE (تدقيق ٢/٧): تسديد ذمّة المورد عبر بيت صيرفة يُقيَّد EXCHANGE_SETTLE ويخفّض AP
  // (مرآة reconcileSupplierBalances السطر ١٨٠). كان مُغفَلاً من المُرحَّل ⇒ الكشف لا يتّزن مع الرصيد
  // الجاري عند وجود تسديد صيرفة. نُدرجه بإشارة سالبة هنا وفي حركة الفترة أدناه (متماثلاً فلا انحراف).
  // أثر AP الموحَّد (القديم PURCHASE + الحديث GRNI/ADJUST)، بلا OPENING (يُحسَب منفصلاً أعلاه).
  const entriesRow = await db
    .select({
      v: sql<string>`COALESCE(SUM(${supplierApEffectSql(ACCT, { includeOpening: false })}), 0)`,
    })
    .from(accountingEntries)
    .where(
      and(
        isSupplierApLedgerEntrySql(ACCT, { includeOpening: false }),
        eq(accountingEntries.supplierId, supplierId),
        branchCond,
        sql`${accountingEntries.entryDate} < ${from}`,
      ),
    );
  const manualApRow = await db
    .select({
      v: sql<string>`COALESCE(SUM(CAST(${journalLines.credit} AS DECIMAL(15,2)) - CAST(${journalLines.debit} AS DECIMAL(15,2))), 0)`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .where(
      and(
        eq(journalLines.supplierId, supplierId),
        inArray(journalLines.role, ["AP", "ACCOUNTS_PAYABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
        branchId
          ? sql`COALESCE(${journalLines.branchId}, ${journalEntries.branchId}) = ${branchId}`
          : undefined,
        sql`${journalEntries.entryDate} < ${from}`,
      ),
    );
  return opening.plus(money(entriesRow[0]?.v ?? 0)).plus(money(manualApRow[0]?.v ?? 0));
}

/** كشف حساب مورد: أوامر شراء + دفعات (من accountingEntries.PAYMENT_OUT) + ملخّص.
 *  مع فترة اختيارية: الأوامر على orderDate ضمن [from، to+يوم) والدفعات على entryDate
 *  (عمود date ⇒ ‎≤ to يكافئ < to+يوم). بلا فترة = السلوك القديم نفسه. */
export async function getSupplierStatement(
  supplierId: number,
  period: StatementPeriod & { includeItems?: boolean } = {},
): Promise<SupplierStatementResult | null> {
  const db = getDb();
  if (!db) return null;
  const s = (
    await db
      .select({
        id: suppliers.id,
        name: suppliers.name,
        phone: sql<string | null>`COALESCE(NULLIF(${suppliers.whatsapp}, ''), ${suppliers.phone})`,
        city: suppliers.city,
        paymentTerms: suppliers.paymentTerms,
        currentBalance: suppliers.currentBalance,
        currentBalanceUsd: suppliers.currentBalanceUsd,
      })
      .from(suppliers)
      .where(eq(suppliers.id, supplierId))
      .limit(1)
  )[0];
  if (!s) return null;
  const { from, to, branchId } = period;

  const poConds = [eq(purchaseOrders.supplierId, supplierId)];
  // تدقيق ١٧/٧: اقصر الكشف على الأوامر الملتزمة مالياً (CONFIRMED/RECEIVED) — مطابقةً لـsupplierOpeningBalance
  // وreconcileSupplierBalances. كان يُدرج DRAFT/SENT/CANCELLED بكامل قيمتها في totalPurchases ودفتر الحركات
  // فلا يتّزن الكشف مع currentBalance بمجرّد وجود أمر ملغى أو مسودّة.
  poConds.push(inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]));
  if (branchId) poConds.push(eq(purchaseOrders.branchId, branchId));
  const poActor = alias(users, "supplierStatementPoActor");
  const pos = await db
    .select({
      id: purchaseOrders.id,
      poNumber: purchaseOrders.poNumber,
      orderDate: purchaseOrders.orderDate,
      expectedDeliveryDate: purchaseOrders.expectedDeliveryDate,
      // paidAmount هو إجمالي ما نُسب لهذا الأمر، ويُحدَّث ذرياً مع قيد PAYMENT_OUT
      // داخل receivePurchase. استعمال scalar subquery ثانية هنا أعاد صفراً في MySQL/Drizzle
      // رغم وجود القيد المرتبط، فكان صف الأمر وsummary.totalPaid يناقضان حركة الدفعة نفسها.
      // نبقي total من قيود PURCHASE لأنه يمثل المستلم فعلاً عند الاستلام الجزئي، بينما
      // paidAmount هو الحقل التراكمي المرجعي للأمر (والاسترداد يظهر كحركة PAYMENT_IN مستقلة).
      total: purchaseOrders.total,
      paidAmount: purchaseOrders.paidAmount,
      agreedCurrency: purchaseOrders.agreedCurrency,
      usdTotal: purchaseOrders.usdTotal,
      paidUsd: purchaseOrders.paidUsd,
      returnedUsd: purchaseOrders.returnedUsd,
      agreedRate: purchaseOrders.agreedRate,
      supplierId: purchaseOrders.supplierId,
      branchId: purchaseOrders.branchId,
      status: purchaseOrders.status,
      settlementType: purchaseOrders.settlementType,
      createdBy: purchaseOrders.createdBy,
      createdByName: sql<
        string | null
      >`COALESCE(${poActor.name}, ${poActor.username})`,
    })
    .from(purchaseOrders)
    .leftJoin(poActor, eq(poActor.id, purchaseOrders.createdBy))
    .where(and(...poConds))
    .orderBy(desc(purchaseOrders.orderDate));

  // نجمع مشتريات كل أمر من GL باستعلام مستقل. «اعتراف الشراء» يوحّد النموذجين: قيد PURCHASE
  // القديم، وقيد فاتورة المورّد GRNI/ADJUST الحديث (المصدر: supplierApEffect.ts). بلا هذا التوحيد
  // كان الأمر الحديث يُسقَط من الكشف لغياب قيد PURCHASE بينما رصيده صحيح.
  const recognitionSql = isSupplierApRecognitionSql(ACCT);
  const periodPurchasePredicate = sql`
    ${recognitionSql}
    ${from ? sql`AND ${accountingEntries.entryDate} >= ${from}` : sql``}
    ${to ? sql`AND ${accountingEntries.entryDate} <= ${to}` : sql``}
  `;
  const purchaseTotals = pos.length
    ? await db
        .select({
          purchaseOrderId: accountingEntries.purchaseOrderId,
          total: sql<string>`COALESCE(SUM(CASE WHEN ${recognitionSql} THEN CAST(${accountingEntries.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
          periodTotal: sql<string>`COALESCE(SUM(CASE WHEN ${periodPurchasePredicate} THEN CAST(${accountingEntries.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
          balance: sql<string>`COALESCE(SUM(${supplierApEffectSql(ACCT, { includeOpening: false })}), 0)`,
          linkedPaid: sql<string>`COALESCE(SUM(CASE
            WHEN ${accountingEntries.entryType} IN ('PAYMENT_OUT','EXCHANGE_SETTLE') AND COALESCE(${accountingEntries.dedupeKey},'') NOT LIKE 'PURCHASE_RETURN_REVERSAL_PAYMENT:%' AND NOT ${supplierBookSourceClaimedSql(accountingEntries.id)} THEN ${accountingEntries.amount}
            WHEN ${accountingEntries.entryType} = 'PAYMENT_IN' AND COALESCE(${accountingEntries.dedupeKey},'') NOT LIKE 'PURCHASE_RETURN_REFUND:%' AND NOT ${supplierBookSourceClaimedSql(accountingEntries.id)} THEN -${accountingEntries.amount}
            ELSE 0 END),0)`,
          recognitionDate: sql<Date | null>`MIN(CASE WHEN ${recognitionSql} THEN ${accountingEntries.entryDate} END)`,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.supplierId, supplierId),
            isSupplierApLedgerEntrySql(ACCT, { includeOpening: false }),
            inArray(
              accountingEntries.purchaseOrderId,
              pos.map((p) => Number(p.id)),
            ),
          ),
        )
        .groupBy(accountingEntries.purchaseOrderId)
    : [];
  const totalByPurchaseOrder = new Map(
    purchaseTotals.map((row) => [Number(row.purchaseOrderId), row]),
  );
  const settlements = await loadPurchaseSettlements(db, pos);
  const posWithTotals = pos.flatMap((po) => {
    const gl = totalByPurchaseOrder.get(Number(po.id));
    if (!gl || !gl.recognitionDate) return [];
    if ((from || to) && money(gl.periodTotal).isZero()) return [];
    const total = money(gl.total);
    const settlement = settlements.get(Number(po.id))!;
    const effectivePaid = money(settlement.paidAmountIqd);
    const openBalance = money(settlement.remainingAmountIqd);
    const validGlPaid = money(gl.linkedPaid).gt(0)
      ? money(gl.linkedPaid)
      : money(0);
    const cappedEffectivePaid = Decimal.min(nonNegativeStatementMoney(effectivePaid.minus(settlement.bookPaidAmountIqd ?? 0)), total);
    const settledBeyondGl = nonNegativeStatementMoney(
      cappedEffectivePaid.minus(validGlPaid),
    );

    return [
      {
        ...po,
        total: toDbMoney(total),
        periodTotal: toDbMoney(gl.periodTotal),
        // «مسدّد/مخفّض» = القيمة الأعلى بين مدفوع أمر الشراء ومدفوع الدفتر العام؛ يضمن ظهور التسوية التلقائية FIFO.
        paidAmount: toDbMoney(effectivePaid),
        settlement,
        // للاستعمال الداخلي فقط (أعمار الذمم وحساب الدفعات غير المخصصة) — لا يدخل الصفّ المُرسَل للواجهة.
        _openBalance: openBalance,
        _recognitionDate: gl.recognitionDate,
        _settledBeyondGl: settledBeyondGl,
      },
    ];
  });

  // كل حركات الدفتر المؤثّرة على AP المورد ضمن الفترة (PAYMENT_OUT/PAYMENT_IN/RETURN).
  // كان السابق PAYMENT_OUT فقط ⇒ استرداد المورد ومرتجع الشراء يغيبان عن الكشف فلا يتّزن
  // (الرصيد الجاري ≠ المُرحَّل + مشتريات الفترة − دفعات الفترة المعروضة). الفلترة على تاريخ القيد
  // نفسه: حركة داخل الفترة على أمر أقدم تظهر (الدلالة المحاسبية).
  // FI-01: تشمل الحركة شراء الأصول اليتيم (PURCHASE بلا purchaseOrderId) ليَظهر في الكشف ويتّزن
  // الرصيد مع currentBalance؛ شراء PO يُعرَض من purchaseOrders أعلاه ⇒ نَستثنيه هنا (لا ازدواج).
  // EXCHANGE-SETTLE (تدقيق ٢/٧): تسديد الصيرفة يظهر ضمن حركة الفترة أيضاً (متماثلاً مع المُرحَّل).
  // ب-١ (١٦/٨): OPENING يدخل الحركة **مع وجود فترة فقط** — المُرحَّل صار مقصوراً على ما قبل
  // `from`، فتصحيحٌ داخل الفترة يجب أن يُعرَض حركةً وإلّا اختلّ اتزان الكشف. بلا فترة يبقى
  // مستبعَداً لأنّ المُرحَّل يشمله كاملاً (وإلّا احتُسب مرّتين).
  const openingMoveSql = from
    ? sql` OR ${accountingEntries.entryType} = 'OPENING'`
    : sql``;
  // قيود فاتورة المورّد GRNI عديمةُ الـPO (فاتورةٌ مطابَقة على عدّة أوامر + **كلّ** عكسِ فاتورة —
  // supplierInvoices.ts يرحّلها بـpurchaseOrderId=null) تحرّك الذمّة لكنّها لا تنتمي لصفّ أمر، فتُعرَض
  // هنا حركةً كي تَظهر ويتّزن الرصيد (أمسكه Codex على PR #1079: بدونها الأمرُ المجمَّع يختفي وعكسُ
  // الفاتورة لا يخفض الرصيد ⇒ unpaid يبقى 60 والرصيد صفر). PO-linked GRNI يبقى في صفّ الأمر (لا ازدواج).
  const grniOrphanMove = sql`(${accountingEntries.entryType} = 'ADJUST' AND ${accountingEntries.purchaseOrderId} IS NULL AND (${accountingEntries.dedupeKey} REGEXP ${GRNI_SUPPLIER_INVOICE_FORWARD_REGEXP} OR ${accountingEntries.dedupeKey} REGEXP ${GRNI_SUPPLIER_INVOICE_REVERSAL_REGEXP}))`;
  const fulfillmentCostMove = sql`(${accountingEntries.entryType} = 'ADJUST' AND ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_CHARGE_COST:%')`;
  const payConds = [
    sql`(${accountingEntries.entryType} IN ('PAYMENT_OUT','PAYMENT_IN','RETURN','EXCHANGE_SETTLE') OR (${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.purchaseOrderId} IS NULL) OR ${grniOrphanMove} OR ${fulfillmentCostMove}${openingMoveSql})`,
    isSupplierApLedgerEntrySql(ACCT),
    eq(accountingEntries.supplierId, supplierId),
  ];
  if (branchId) payConds.push(eq(accountingEntries.branchId, branchId));
  if (from) payConds.push(sql`${accountingEntries.entryDate} >= ${from}`);
  if (to) payConds.push(sql`${accountingEntries.entryDate} <= ${to}`);
  const paymentActor = alias(users, "supplierStatementPaymentActor");
  const payments = await db
    .select({
      id: accountingEntries.id,
      entryType: accountingEntries.entryType,
      dedupeKey: accountingEntries.dedupeKey,
      purchaseOrderId: accountingEntries.purchaseOrderId,
      receiptId: accountingEntries.receiptId,
      amount: accountingEntries.amount,
      entryDate: accountingEntries.entryDate,
      notes: accountingEntries.notes,
      voucherNumber: receipts.voucherNumber,
      paymentMethod: receipts.paymentMethod,
      referenceNumber: receipts.referenceNumber,
      exchangeHouseId: exchangeTransactions.exchangeHouseId,
      exchangeHouseName: exchangeHouses.name,
      createdBy: sql<
        number | null
      >`COALESCE(${accountingEntries.createdBy}, ${receipts.createdBy})`,
      createdByName: sql<
        string | null
      >`COALESCE(${accountingEntries.createdByNameSnapshot}, ${paymentActor.name}, ${paymentActor.username})`,
    })
    .from(accountingEntries)
    .leftJoin(receipts, eq(receipts.id, accountingEntries.receiptId))
    .leftJoin(
      exchangeTransactions,
      eq(exchangeTransactions.receiptId, receipts.id),
    )
    .leftJoin(
      exchangeHouses,
      eq(exchangeHouses.id, exchangeTransactions.exchangeHouseId),
    )
    .leftJoin(
      paymentActor,
      eq(
        paymentActor.id,
        sql`COALESCE(${accountingEntries.createdBy}, ${receipts.createdBy})`,
      ),
    )
    .where(and(...payConds))
    .orderBy(asc(accountingEntries.entryDate), asc(accountingEntries.id));

  const manualApPeriodRows = await db
    .select({
      id: journalLines.id,
      entryDate: journalEntries.entryDate,
      debit: journalLines.debit,
      credit: journalLines.credit,
      notes: accountingEntries.notes,
      createdBy: accountingEntries.createdBy,
      createdByName: accountingEntries.createdByNameSnapshot,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .leftJoin(accountingEntries, eq(accountingEntries.id, journalEntries.entryId))
    .where(
      and(
        eq(journalLines.supplierId, supplierId),
        inArray(journalLines.role, ["AP", "ACCOUNTS_PAYABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
        branchId
          ? sql`COALESCE(${journalLines.branchId}, ${journalEntries.branchId}) = ${branchId}`
          : undefined,
        from ? sql`${journalEntries.entryDate} >= ${from}` : undefined,
        to ? sql`${journalEntries.entryDate} <= ${to}` : undefined,
      ),
    )
    .orderBy(asc(journalEntries.entryDate), asc(journalLines.id));

  const manualApPayments = manualApPeriodRows.flatMap((m) => {
    const net = money(m.credit).minus(money(m.debit));
    if (net.isZero()) return [];
    return [
      {
        id: -4_000_000_000 - Number(m.id),
        entryType: "MANUAL_JOURNAL",
        dedupeKey: null as string | null,
        purchaseOrderId: null as number | null,
        receiptId: null as number | null,
        amount: toDbMoney(net),
        entryDate: new Date(m.entryDate),
        notes: m.notes ? String(m.notes) : "قيد يدوي على حساب المورد",
        voucherNumber: null as string | null,
        paymentMethod: "MANUAL_JOURNAL" as string | null,
        referenceNumber: null as string | null,
        exchangeHouseId: null as number | null,
        exchangeHouseName: null as string | null,
        createdBy: m.createdBy != null ? Number(m.createdBy) : null,
        createdByName: m.createdByName ?? null,
      },
    ];
  });

  const combinedPayments = [...payments, ...manualApPayments].sort(
    (a, b) =>
      new Date(a.entryDate).getTime() - new Date(b.entryDate).getTime() ||
      a.id - b.id,
  );

  const openingBalance = await supplierOpeningBalance(
    supplierId,
    from,
    branchId,
    to,
  );

  // أموال بدقّة decimal.js (§٥).
  const totalPurchases = sumMoney(posWithTotals.map((p) => p.periodTotal ?? 0));
  const totalPaid = combinedPayments.reduce(
    (acc, p) =>
      p.entryType === "PAYMENT_OUT" || p.entryType === "EXCHANGE_SETTLE"
        ? acc.plus(money(p.amount))
        : p.entryType === "PAYMENT_IN"
          ? acc.minus(money(p.amount))
          : acc,
    money(0),
  );
  const signedEntryDelta = (p: (typeof combinedPayments)[number]) => {
    const amount = money(p.amount);
    const grni = classifyGrniApEntry(p.entryType, p.dedupeKey);
    if (
      p.entryType === "PAYMENT_OUT" ||
      p.entryType === "EXCHANGE_SETTLE" ||
      grni === "REVERSAL"
    ) {
      return amount.negated();
    }
    return amount;
  };
  const periodEntryEffect = combinedPayments.reduce(
    (acc, p) => acc.plus(signedEntryDelta(p)),
    money(0),
  );
  let ledgerCredit = totalPurchases;
  let ledgerDebit = money(0);
  for (const p of combinedPayments) {
    const delta = signedEntryDelta(p);
    if (delta.isNegative()) ledgerDebit = ledgerDebit.plus(delta.abs());
    else ledgerCredit = ledgerCredit.plus(delta);
  }
  const closingBalance = openingBalance
    .plus(totalPurchases)
    .plus(periodEntryEffect);
  const unpaid = closingBalance.isPositive() ? closingBalance : money(0);
  const currentBalance = branchId
    ? closingBalance
    : money(s.currentBalance ?? "0");

  // أعمار الذمم لكل أمرٍ (منهجيةٌ مطابقة لـgetAPAging: DATEDIFF على تاريخ الاعتراف، دلاء
  // ٠-٣٠/٣١-٦٠/٦١-٩٠/+٩٠). المجموع لا يُطابق بالضرورة currentBalance (دفعاتٌ غير مخصَّصة/رصيدٌ
  // افتتاديّ) — الفرق يُكشَف صراحةً بدل إخفائه، بنفس تعامل getAPAging مع unbucketed.
  // مراجعة Codex #966: كان الحساب فرقَ طوابع زمنية خام مقسوماً على ٢٤ ساعة (يفترض دورةً كاملةً)،
  // بينما getAPAging أعلاه يستعمل DATEDIFF على تاريخَين خامّين (تقويميّ لا زمنيّ) — فأمرٌ تاريخُه
  // قبل ٣١ يوماً تقويمياً بالضبط لكن أقلّ من ٣١×٢٤ ساعة (لم يمرّ وقت اليوم نفسه بعد) يقع هنا في
  // ٠-٣٠ بينما تقرير أعمار الذمم يضعه في ٣١-٦٠ ⇒ تباعدٌ بين الشاشتين حتى يعبر وقت الترحيل الأصليّ.
  // الإصلاح: نفس دلالة DATEDIFF(UTC_DATE(), DATE(x)) — فرق تاريخَين تقويميَّين بـUTC، لا فرق آنَين.
  const utcDateOnlyMs = (d: Date) =>
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const todayUtcMs = utcDateOnlyMs(new Date());
  const agingBuckets = {
    d0_30: money(0),
    d31_60: money(0),
    d61_90: money(0),
    d91p: money(0),
  };
  for (const p of posWithTotals) {
    if (!p._openBalance || p._openBalance.lte(0) || !p._recognitionDate)
      continue;
    const days = Math.round(
      (todayUtcMs - utcDateOnlyMs(new Date(p._recognitionDate))) / 86400000,
    );
    if (days <= 30)
      agingBuckets.d0_30 = agingBuckets.d0_30.plus(p._openBalance);
    else if (days <= 60)
      agingBuckets.d31_60 = agingBuckets.d31_60.plus(p._openBalance);
    else if (days <= 90)
      agingBuckets.d61_90 = agingBuckets.d61_90.plus(p._openBalance);
    else agingBuckets.d91p = agingBuckets.d91p.plus(p._openBalance);
  }
  const bucketedTotal = agingBuckets.d0_30
    .plus(agingBuckets.d31_60)
    .plus(agingBuckets.d61_90)
    .plus(agingBuckets.d91p);
  // غير مصنَّف = الفرق بين الرصيد الحالي ومجموع الدلاء — يشمل الرصيد الافتتاديّ المستورد وشراء
  // الأصول اليتيم (بلا أمر شراء)، ويُثبِّت الثابت: الدلاء + غير مصنَّف === الرصيد الحالي دائماً.
  const unbucketed = currentBalance.minus(bucketedTotal);

  // دفعاتٌ للمورد (PAYMENT_OUT) غير مربوطةٍ بأمر شراءٍ بعينه («دفعة مستقلة») — هذا هو السبب
  // الجذريّ الأكثر شيوعاً لتباعد «المتبقّي» المجموع لكل الأوامر عن «غير مدفوع» الحقيقي: مبلغٌ
  // دخل الحساب فعلاً وخفّض ما ندين به، لكن لم يُخصَّص بعد لفاتورةٍ محدَّدة فيبقى غامضاً في
  // الشاشة القديمة. يُحسَب ضمن نفس فلتر الفترة/الفرع المُطبَّق على `payments` أعلاه،
  // مع استبعاد ما تم تسويته فعلياً على الأوامر (كالتسوية التلقائية FIFO).
  const bookSourceClaims = await loadSupplierBookSourceClaims(
    db,
    combinedPayments.filter((row) => row.id > 0).map((row) => Number(row.id)),
  );
  const rawUnallocatedPayments = combinedPayments.reduce(
    (acc, p) =>
      p.entryType === "PAYMENT_OUT" && p.purchaseOrderId == null && !bookSourceClaims.has(Number(p.id))
        ? acc.plus(money(p.amount))
        : acc,
    money(0),
  );
  const totalSettledBeyondGl = posWithTotals.reduce(
    (acc, p) => acc.plus(p._settledBeyondGl),
    money(0),
  );
  const remainingUnallocated = rawUnallocatedPayments.minus(totalSettledBeyondGl);
  const unallocatedPayments = remainingUnallocated.isPositive()
    ? remainingUnallocated
    : money(0);

  // أذونات الاستلام المخزني المرحّلة ذات الأصل NATIVE غير المفوترة بعد (إفصاح رقابي للمحاسب)
  const unbilledReceiptRows = await db
    .select({
      goodsReceiptId: goodsReceipts.id,
      receiptNumber: goodsReceipts.receiptNumber,
      purchaseOrderId: goodsReceipts.purchaseOrderId,
      poNumber: purchaseOrders.poNumber,
      receivedAt: goodsReceipts.receivedAt,
      totalAmount: goodsReceipts.totalAmount,
      notes: goodsReceipts.notes,
    })
    .from(goodsReceipts)
    .leftJoin(purchaseOrders, eq(purchaseOrders.id, goodsReceipts.purchaseOrderId))
    .where(
      and(
        eq(goodsReceipts.supplierId, supplierId),
        eq(goodsReceipts.status, "POSTED"),
        eq(goodsReceipts.origin, "NATIVE"),
        branchId ? eq(goodsReceipts.branchId, branchId) : undefined,
        sql`NOT EXISTS (
          SELECT 1
          FROM goodsReceiptItems gri
          INNER JOIN supplierInvoiceMatchAllocations sima ON sima.goodsReceiptItemId = gri.id
          INNER JOIN supplierInvoiceMatchRuns simr ON simr.id = sima.matchRunId
          INNER JOIN supplierInvoices si ON si.id = simr.supplierInvoiceId
          WHERE gri.goodsReceiptId = ${goodsReceipts.id}
            AND si.status = 'POSTED'
            AND si.postingEntryId IS NOT NULL
        )`,
      ),
    );

  const poIds = posWithTotals.map((p) => Number(p.id)).filter((id) => id > 0);
  const includeItems = period.includeItems !== false;
  const poItemMap = new Map<number, ProvenanceSubItem[]>();
  const poDetailedItemsMap = new Map<number, SupplierStatementLineItem[]>();
  if (poIds.length > 0) {
    const poItemRows = await db
      .select({
        purchaseOrderId: purchaseOrderItems.purchaseOrderId,
        id: purchaseOrderItems.id,
        productId: productVariants.productId,
        variantId: purchaseOrderItems.variantId,
        name: products.name,
        sku: productVariants.sku,
        quantity: purchaseOrderItems.quantity,
        unitPrice: purchaseOrderItems.unitPrice,
        listUnitPrice: purchaseOrderItems.listUnitPrice,
        total: purchaseOrderItems.total,
        usdTotal: purchaseOrderItems.usdTotal,
      })
      .from(purchaseOrderItems)
      .leftJoin(productVariants, eq(productVariants.id, purchaseOrderItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(purchaseOrderItems.purchaseOrderId, poIds));

    for (const it of poItemRows) {
      const poId = Number(it.purchaseOrderId);
      const list = poItemMap.get(poId) ?? [];
      list.push({
        id: it.id,
        label: it.name || "صنف أمر شراء",
        amount: toDbMoney(money(it.total ?? 0)),
        quantity: it.quantity != null ? Number(it.quantity) : undefined,
        unitPrice: it.unitPrice != null ? toDbMoney(money(it.unitPrice)) : undefined,
        type: "item",
      });
      poItemMap.set(poId, list);
      if (includeItems) {
        const dList = poDetailedItemsMap.get(poId) ?? [];
        const unit = money(it.unitPrice ?? 0);
        const listUnit = it.listUnitPrice != null ? money(it.listUnitPrice) : unit;
        const qty = money(it.quantity ?? 0);
        const disc = listUnit.gt(unit) ? listUnit.minus(unit).mul(qty) : money(0);
        dList.push({
          id: Number(it.id),
          productId: it.productId != null ? Number(it.productId) : null,
          variantId: it.variantId != null ? Number(it.variantId) : null,
          productName: it.name || "صنف أمر شراء",
          sku: it.sku ?? null,
          quantity: String(it.quantity ?? "0"),
          unitPrice: toDbMoney(unit),
          discount: toDbMoney(disc),
          total: toDbMoney(money(it.total ?? 0)),
        });
        poDetailedItemsMap.set(poId, dList);
      }
    }
  }

  // حساب لقطات الرصيد قبل/بعد لكل حركة وأمر شراء بترتيب زمني موحد
  const runningEvents: Array<{
    kind: "PO" | "PAY";
    id: number;
    ts: number;
    delta: Decimal;
  }> = [
    ...posWithTotals.map((p) => ({
      kind: "PO" as const,
      id: Number(p.id),
      ts: new Date(p._recognitionDate ?? p.orderDate).getTime(),
      delta: money(p.periodTotal ?? 0),
    })),
    ...combinedPayments.map((p) => ({
      kind: "PAY" as const,
      id: Number(p.id),
      ts: new Date(p.entryDate).getTime(),
      delta: signedEntryDelta(p),
    })),
  ].sort((a, b) => a.ts - b.ts || (a.kind === b.kind ? a.id - b.id : a.kind === "PO" ? -1 : 1));

  const poSnapMap = new Map<number, { before: string; after: string }>();
  const paySnapMap = new Map<number, { before: string; after: string }>();
  let runningBal = openingBalance;
  for (const ev of runningEvents) {
    const before = toDbMoney(runningBal);
    runningBal = runningBal.plus(ev.delta);
    const after = toDbMoney(runningBal);
    if (ev.kind === "PO") poSnapMap.set(ev.id, { before, after });
    else paySnapMap.set(ev.id, { before, after });
  }

  return {
      supplier: s,
      unbilledReceipts: unbilledReceiptRows.map((r) => ({
        goodsReceiptId: Number(r.goodsReceiptId),
        receiptNumber: r.receiptNumber,
        purchaseOrderId: r.purchaseOrderId ? Number(r.purchaseOrderId) : null,
        poNumber: r.poNumber ?? null,
        receivedAt: r.receivedAt,
        totalAmount: String(r.totalAmount ?? "0.00"),
        notes: r.notes ?? null,
      })),
      purchaseOrders: posWithTotals.map((p) => {
        const poTotal = toDbMoney(money(p.total ?? 0));
        const rawItems = poItemMap.get(Number(p.id)) ?? [];
        const subItems: ProvenanceSubItem[] = [...rawItems];
        if (subItems.length === 0) {
          subItems.push({
            id: `po-${p.id}`,
            label: `أمر شراء #${p.poNumber}`,
            amount: poTotal,
          });
        } else {
          const currentSum = subItems.reduce((acc, it) => acc.plus(money(it.amount)), money(0));
          const diff = money(poTotal).minus(currentSum);
          if (!diff.isZero() && diff.abs().lte(100)) {
            subItems.push({
              id: `adj-po-${p.id}`,
              label: "تسوية / مصاريف شحن وكمرك",
              amount: diff.isNegative() ? `-${toDbMoney(diff.abs())}` : toDbMoney(diff),
              type: "adjustment",
            });
          }
        }

        const reconciliation = computeProvenanceReconciliation(poTotal, subItems);
        const poProvenance: FinancialCellProvenancePayload = {
          movementType: "delivery",
          title: `أمر شراء #${p.poNumber}`,
          totalAmount: poTotal,
          party: {
            name: s.name,
            kind: "supplier",
            id: s.id,
            phone: s.phone,
          },
          documentRef: {
            docType: "purchase_order",
            docNumber: p.poNumber,
            docId: Number(p.id),
            date: p.orderDate instanceof Date ? p.orderDate.toISOString() : String(p.orderDate),
          },
          docRefs: [
            {
              docType: "purchase_order",
              docNumber: p.poNumber,
              docId: Number(p.id),
              date: p.orderDate instanceof Date ? p.orderDate.toISOString() : String(p.orderDate),
            },
          ],
          actorName: p.createdByName,
          actor: p.createdByName ? { name: p.createdByName, id: p.createdBy ? Number(p.createdBy) : null } : null,
          notes: `حالة أمر الشراء: ${p.status}`,
          subItems,
          reconciliation,
        };

        const snap = poSnapMap.get(Number(p.id));
        return {
          id: Number(p.id),
          poNumber: p.poNumber,
          orderDate: p.orderDate,
          expectedDeliveryDate: p.expectedDeliveryDate,
          total: String(p.total),
          periodTotal: String(p.periodTotal ?? p.total),
          paidAmount: String(p.paidAmount),
          settlement: p.settlement,
          settlementType: p.settlementType,
          agreedCurrency: p.agreedCurrency,
          usdTotal: p.usdTotal,
          status: p.status,
          createdBy: p.createdBy ? Number(p.createdBy) : null,
          createdByName: p.createdByName,
          ...(snap ? { balanceBefore: snap.before, balanceAfter: snap.after } : {}),
          ...(includeItems ? { items: poDetailedItemsMap.get(Number(p.id)) ?? [] } : {}),
          provenance: poProvenance,
        };
      }),
      payments: combinedPayments.map((p) => {
        const pAmount = toDbMoney(money(p.amount ?? 0));
        let movementType: ProvenanceMovementType = "delivery";
        if (p.entryType === "PAYMENT_IN") {
          movementType = "collection";
        } else if (p.entryType === "RETURN") {
          movementType = "difference";
        } else if (p.entryType === "PURCHASE" || p.entryType === "ADJUST" || p.entryType === "MANUAL_JOURNAL") {
          movementType = "expense";
        }

        const docRefs: ProvenanceDocumentRef[] = [];
        if (p.voucherNumber) {
          docRefs.push({
            docType: "voucher",
            docNumber: p.voucherNumber,
            date: p.entryDate instanceof Date ? p.entryDate.toISOString() : String(p.entryDate),
          });
        }
        if (p.purchaseOrderId) {
          docRefs.push({
            docType: "purchase_order",
            docNumber: `PO-${p.purchaseOrderId}`,
            docId: p.purchaseOrderId,
            date: p.entryDate instanceof Date ? p.entryDate.toISOString() : String(p.entryDate),
          });
        }
        if (p.receiptId) {
          docRefs.push({
            docType: "receipt",
            docNumber: p.referenceNumber || `REC-${p.receiptId}`,
            docId: p.receiptId,
            date: p.entryDate instanceof Date ? p.entryDate.toISOString() : String(p.entryDate),
          });
        }

        const isFulfillmentCost =
          p.entryType === "ADJUST" &&
          typeof p.dedupeKey === "string" &&
          p.dedupeKey.startsWith("FULFILLMENT_CHARGE_COST:");
        const defaultLabel = isFulfillmentCost
          ? "أجور تنفيذ / شحن"
          : p.entryType === "MANUAL_JOURNAL"
            ? "قيد يدوي على حساب المورد"
            : p.entryType === "PAYMENT_OUT"
              ? "دفعة سداد مورد"
              : p.entryType === "PAYMENT_IN"
                ? "استرداد / إشعار دائن من مورد"
                : p.entryType === "RETURN"
                  ? "مرتجع مشتريات"
                  : "تسوية حساب مورد";
        const subItems: ProvenanceSubItem[] = [
          {
            id: `pay-${p.id}`,
            label: p.notes || defaultLabel,
            amount: pAmount,
          },
        ];

        const paymentProvenance: FinancialCellProvenancePayload = {
          movementType,
          title:
            p.notes ||
            (isFulfillmentCost
              ? "أجور تنفيذ / شحن"
              : p.entryType === "MANUAL_JOURNAL"
                ? "قيد يدوي"
                : p.entryType === "PAYMENT_OUT"
                  ? "سند صرف مورد"
                  : "حركة حساب مورد"),
          totalAmount: pAmount,
          party: {
            name: s.name,
            kind: "supplier",
            id: s.id,
            phone: s.phone,
          },
          documentRef: docRefs[0] ?? null,
          docRefs,
          paymentMethod: p.paymentMethod,
          actorName: p.createdByName,
          actor: p.createdByName
            ? { name: p.createdByName, id: p.createdBy ? Number(p.createdBy) : null }
            : null,
          notes: p.notes,
          subItems,
          reconciliation: computeProvenanceReconciliation(pAmount, subItems),
        };
        const snap = paySnapMap.get(Number(p.id));

        return {
          id: Number(p.id),
          entryType: p.entryType,
          dedupeKey: p.dedupeKey ?? null,
          purchaseOrderId: p.purchaseOrderId ? Number(p.purchaseOrderId) : null,
          receiptId: p.receiptId ? Number(p.receiptId) : null,
          amount: String(p.amount),
          entryDate: p.entryDate as Date,
          notes: p.notes ?? (isFulfillmentCost ? "أجور تنفيذ / شحن" : p.notes),
          voucherNumber: p.voucherNumber,
          paymentMethod: p.paymentMethod,
          referenceNumber: p.referenceNumber,
          exchangeHouseId: p.exchangeHouseId ? Number(p.exchangeHouseId) : null,
          exchangeHouseName: p.exchangeHouseName,
          createdBy: p.createdBy ? Number(p.createdBy) : null,
          createdByName: p.createdByName,
          ...(snap ? { balanceBefore: snap.before, balanceAfter: snap.after } : {}),
          provenance: paymentProvenance,
        };
      }),
    ledger: {
      openingBeforeFrom: toDbMoney(openingBalance),
      totalCredit: toDbMoney(ledgerCredit),
      totalDebit: toDbMoney(ledgerDebit),
      closingBalance: toDbMoney(closingBalance),
    },
    summary: {
      totalPurchases: toDbMoney(totalPurchases),
      totalPaid: toDbMoney(totalPaid),
      unpaid: toDbMoney(unpaid),
      currentBalance: toDbMoney(currentBalance),
      openingBalance: toDbMoney(openingBalance),
      openingBeforeFrom: toDbMoney(openingBalance),
      unallocatedPayments: toDbMoney(unallocatedPayments),
      unallocatedCredit: toDbMoney(
        unallocatedPayments.gt(0)
          ? unallocatedPayments
          : currentBalance.lt(0)
            ? currentBalance.abs()
            : money(0),
      ),
      aging: {
        d0_30: toDbMoney(agingBuckets.d0_30),
        d31_60: toDbMoney(agingBuckets.d31_60),
        d61_90: toDbMoney(agingBuckets.d61_90),
        d91p: toDbMoney(agingBuckets.d91p),
        unbucketed: toDbMoney(unbucketed),
      },
    },
  };
}
