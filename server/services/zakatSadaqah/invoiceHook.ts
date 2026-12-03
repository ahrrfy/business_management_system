import Decimal from "decimal.js";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  accountingEntries,
  auditLogs,
  deliveryConsignments,
  invoiceItems,
  invoices,
  onlineOrders,
  products,
  productVariants,
  sadaqahCarryovers,
  sadaqahInvoiceAllocations,
  sadaqahMonthlyRuns,
  sadaqahRules,
  workOrders,
} from "../../../drizzle/schema";
import {
  evaluateInvoiceSadaqah,
  type InvoiceSadaqahFact,
  type SadaqahRuleConfig,
} from "../../../shared/sadaqahRuleEngine";
import {
  SADAQAH_EFFECTIVE_START_DATE,
  SADAQAH_EFFECTIVE_START_MONTH,
} from "../../../shared/zakatSadaqahTerms";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, round2, toDateStr, toDbMoney } from "../money";
import {
  postSadaqahAccrualEntryTx,
  postSadaqahReversalEntryTx,
  reconcileCompanyRunInterbranchLedgerTx,
} from "./posting";

export interface ActiveSadaqahRuleRow extends SadaqahRuleConfig {
  id: number;
  name: string;
  version: number;
}

function nextYearMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (m >= 12) {
    return `${String(y + 1).padStart(4, "0")}-01`;
  }
  return `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;
}

export async function hasAnyActiveSadaqahRuleTx(tx: Tx): Promise<boolean> {
  const [row] = await tx
    .select({ id: sadaqahRules.id })
    .from(sadaqahRules)
    .where(eq(sadaqahRules.isActive, true))
    .limit(1);
  return row != null;
}

export async function readActiveSadaqahRuleTx(
  tx: Tx,
  branchId?: number | null,
): Promise<ActiveSadaqahRuleRow | null> {
  if (branchId != null) {
    const [branchRule] = await tx
      .select()
      .from(sadaqahRules)
      .where(eq(sadaqahRules.branchScopeId, branchId))
      .orderBy(desc(sadaqahRules.id))
      .limit(1);
    if (branchRule) {
      if (!branchRule.isActive) return null;
      return {
        id: Number(branchRule.id),
        name: branchRule.name,
        isActive: branchRule.isActive,
        mode: branchRule.mode,
        minInvoiceAmount: String(branchRule.minInvoiceAmount),
        ratePercent: String(branchRule.ratePercent),
        fixedAmount: String(branchRule.fixedAmount),
        branchScopeId:
          branchRule.branchScopeId != null
            ? Number(branchRule.branchScopeId)
            : null,
        version: Number(branchRule.version),
      };
    }
  }

  const [companyRule] = await tx
    .select()
    .from(sadaqahRules)
    .where(
      and(
        isNull(sadaqahRules.branchScopeId),
        eq(sadaqahRules.isActive, true),
      ),
    )
    .orderBy(desc(sadaqahRules.id))
    .limit(1);
  if (!companyRule) return null;
  return {
    id: Number(companyRule.id),
    name: companyRule.name,
    isActive: companyRule.isActive,
    mode: companyRule.mode,
    minInvoiceAmount: String(companyRule.minInvoiceAmount),
    ratePercent: String(companyRule.ratePercent),
    fixedAmount: String(companyRule.fixedAmount),
    branchScopeId: null,
    version: Number(companyRule.version),
  };
}

/**
 * يضمن إسناد الاستحقاق الجديد إلى شهر مفتوح غير مصروف، بحيث لا تعلق الفواتير الآجلة
 * المحصّلة متأخراً في شهر أُغلق وصُرف مسيّره بالفعل.
 */
async function resolveOpenAccrualMonthTx(
  tx: Tx,
  preferredMonth: string,
  branchId: number,
): Promise<string> {
  let candidate =
    preferredMonth < SADAQAH_EFFECTIVE_START_MONTH
      ? SADAQAH_EFFECTIVE_START_MONTH
      : preferredMonth;
  const branchScopeKey = `BRANCH:${branchId}`;

  for (let i = 0; i < 24; i += 1) {
    const closedRuns = await tx
      .select({
        id: sadaqahMonthlyRuns.id,
        status: sadaqahMonthlyRuns.status,
        paidAmount: sadaqahMonthlyRuns.paidAmount,
      })
      .from(sadaqahMonthlyRuns)
      .where(
        and(
          eq(sadaqahMonthlyRuns.month, candidate),
          sql`${sadaqahMonthlyRuns.scopeKey} IN ('COMPANY', ${branchScopeKey})`,
        ),
      );
    const isLocked = closedRuns.some(
      (r) => r.status === "DISBURSED" || money(r.paidAmount).gt(0),
    );
    if (!isLocked) {
      return candidate;
    }
    candidate = nextYearMonth(candidate);
  }
  return candidate;
}

const SYSTEM_START_UTC = new Date(`${SADAQAH_EFFECTIVE_START_DATE}T00:00:00Z`);

export interface InvoiceHeaderForSadaqah {
  id: number;
  invoiceNumber: string;
  branchId: number;
  sourceType: typeof invoices.$inferSelect.sourceType;
  status: typeof invoices.$inferSelect.status;
  total: string;
  returnedTotal: string | null;
  deliveryFee: string | null;
  costTotal: string | null;
  cashRoundingAdjustment: string | null;
  invoiceDate: Date;
  paymentDate: Date | null;
}

export interface BuiltInvoiceSadaqahFact {
  fact: InvoiceSadaqahFact;
  invoiceNumber: string;
  invoiceDateStr: string;
  invoiceDateMonth: string;
  completionMonth: string;
}

function computeNetSaleFromHeader(inv: {
  total: string;
  returnedTotal: string | null;
  deliveryFee: string | null;
}): {
  remainingDocTotal: Decimal;
  netSaleD: Decimal;
  returnedD: Decimal;
  deliveryFeeD: Decimal;
} {
  const totalD = money(inv.total);
  const returnedD = money(inv.returnedTotal ?? "0");
  const deliveryFeeD = money(inv.deliveryFee ?? "0");
  const remainingDocTotal = Decimal.max(0, round2(totalD.minus(returnedD)));
  const netSaleD = remainingDocTotal.lte(0)
    ? money(0)
    : Decimal.max(0, round2(remainingDocTotal.minus(deliveryFeeD)));
  return { remainingDocTotal, netSaleD, returnedD, deliveryFeeD };
}

/**
 * بناء حقائق الصدقة لدفعة فواتير باستعلامات مجمّعة (Batch IN) بلا حلقات N+1،
 * مع تخطي استعلامات أوامر الشغل والمتجر والأمانات التالفة تلقائياً إن لم تستلزمها الدفعة.
 */
export async function buildInvoiceSadaqahFactsBatchTx(
  dbOrTx: DB | Tx,
  invoiceIds: readonly number[],
  preloadedHeaders?: ReadonlyMap<number, InvoiceHeaderForSadaqah>,
): Promise<Map<number, BuiltInvoiceSadaqahFact>> {
  const result = new Map<number, BuiltInvoiceSadaqahFact>();
  const uniqueIds = Array.from(
    new Set(
      invoiceIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  );
  if (uniqueIds.length === 0) return result;

  const headersById = new Map<number, InvoiceHeaderForSadaqah>();
  const missingIds: number[] = [];
  for (const id of uniqueIds) {
    const pre = preloadedHeaders?.get(id);
    if (pre) {
      headersById.set(id, pre);
    } else {
      missingIds.push(id);
    }
  }

  if (missingIds.length > 0) {
    const fetched = await dbOrTx
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        branchId: invoices.branchId,
        sourceType: invoices.sourceType,
        status: invoices.status,
        total: invoices.total,
        returnedTotal: invoices.returnedTotal,
        deliveryFee: invoices.deliveryFee,
        costTotal: invoices.costTotal,
        cashRoundingAdjustment: invoices.cashRoundingAdjustment,
        invoiceDate: invoices.invoiceDate,
        paymentDate: invoices.paymentDate,
      })
      .from(invoices)
      .where(inArray(invoices.id, missingIds));
    for (const row of fetched) {
      headersById.set(Number(row.id), {
        id: Number(row.id),
        invoiceNumber: row.invoiceNumber,
        branchId: Number(row.branchId),
        sourceType: row.sourceType,
        status: row.status,
        total: String(row.total),
        returnedTotal:
          row.returnedTotal != null ? String(row.returnedTotal) : null,
        deliveryFee: row.deliveryFee != null ? String(row.deliveryFee) : null,
        costTotal: row.costTotal != null ? String(row.costTotal) : null,
        cashRoundingAdjustment:
          row.cashRoundingAdjustment != null
            ? String(row.cashRoundingAdjustment)
            : null,
        invoiceDate: row.invoiceDate,
        paymentDate: row.paymentDate ?? null,
      });
    }
  }

  const foundIds = Array.from(headersById.keys());
  if (foundIds.length === 0) return result;

  const headerList = Array.from(headersById.values());
  const woInvoiceIds: number[] = [];
  const onlineInvoiceIds: number[] = [];
  for (const inv of headerList) {
    if (inv.sourceType === "WORKORDER") woInvoiceIds.push(inv.id);
    else if (inv.sourceType === "ONLINE") onlineInvoiceIds.push(inv.id);
  }

  const woByInvoiceId = new Map<
    number,
    { status: string; deliveredAt: Date | null }
  >();
  if (woInvoiceIds.length > 0) {
    const woRows = await dbOrTx
      .select({
        invoiceId: workOrders.invoiceId,
        status: workOrders.status,
        deliveredAt: workOrders.deliveredAt,
      })
      .from(workOrders)
      .where(inArray(workOrders.invoiceId, woInvoiceIds));
    for (const wo of woRows) {
      if (wo.invoiceId != null) {
        woByInvoiceId.set(Number(wo.invoiceId), {
          status: wo.status,
          deliveredAt: wo.deliveredAt ?? null,
        });
      }
    }
  }

  const onlineStatusByInvoiceId = new Map<number, string>();
  if (onlineInvoiceIds.length > 0) {
    const ooRows = await dbOrTx
      .select({
        invoiceId: onlineOrders.invoiceId,
        status: onlineOrders.status,
      })
      .from(onlineOrders)
      .where(inArray(onlineOrders.invoiceId, onlineInvoiceIds));
    for (const oo of ooRows) {
      if (oo.invoiceId != null) {
        onlineStatusByInvoiceId.set(Number(oo.invoiceId), oo.status);
      }
    }
  }

  const consignmentsByInvoiceId = new Map<
    number,
    Array<{
      status: string;
      parcelStatus: string;
      moneyStatus: string;
      settledAt: Date | null;
      courierDeliveredAt: Date | null;
    }>
  >();
  const cnRows = await dbOrTx
    .select({
      invoiceId: deliveryConsignments.invoiceId,
      status: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      settledAt: deliveryConsignments.settledAt,
      courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
    })
    .from(deliveryConsignments)
    .where(
      and(
        inArray(deliveryConsignments.invoiceId, foundIds),
        ne(deliveryConsignments.parcelStatus, "CANCELLED"),
      ),
    );
  for (const cn of cnRows) {
    if (cn.invoiceId == null) continue;
    const invId = Number(cn.invoiceId);
    let arr = consignmentsByInvoiceId.get(invId);
    if (!arr) {
      arr = [];
      consignmentsByInvoiceId.set(invId, arr);
    }
    arr.push({
      status: cn.status,
      parcelStatus: cn.parcelStatus,
      moneyStatus: cn.moneyStatus,
      settledAt: cn.settledAt ?? null,
      courierDeliveredAt: cn.courierDeliveredAt ?? null,
    });
  }

  const ledgerByInvoiceId = new Map<
    number,
    Array<{
      entryType: string;
      supplierId: number | null;
      purchaseOrderId: number | null;
      dedupeKey: string | null;
      profit: string;
      cost: string;
    }>
  >();
  const aeRows = await dbOrTx
    .select({
      invoiceId: accountingEntries.invoiceId,
      entryType: accountingEntries.entryType,
      supplierId: accountingEntries.supplierId,
      purchaseOrderId: accountingEntries.purchaseOrderId,
      dedupeKey: accountingEntries.dedupeKey,
      profit: accountingEntries.profit,
      cost: accountingEntries.cost,
    })
    .from(accountingEntries)
    .where(inArray(accountingEntries.invoiceId, foundIds));
  for (const row of aeRows) {
    if (row.invoiceId == null) continue;
    const invId = Number(row.invoiceId);
    let arr = ledgerByInvoiceId.get(invId);
    if (!arr) {
      arr = [];
      ledgerByInvoiceId.set(invId, arr);
    }
    arr.push({
      entryType: row.entryType,
      supplierId: row.supplierId != null ? Number(row.supplierId) : null,
      purchaseOrderId:
        row.purchaseOrderId != null ? Number(row.purchaseOrderId) : null,
      dedupeKey: row.dedupeKey ?? null,
      profit: String(row.profit ?? "0"),
      cost: String(row.cost ?? "0"),
    });
  }

  const damagedCheckInvoiceIds: number[] = [];
  for (const inv of headerList) {
    const lRows = ledgerByInvoiceId.get(inv.id);
    if (!lRows) continue;
    const hasSale = lRows.some(
      (r) => r.entryType === "SALE" && r.supplierId == null,
    );
    const hasConsignmentPurchase = lRows.some(
      (r) => r.entryType === "PURCHASE" && r.purchaseOrderId == null,
    );
    if (hasSale && hasConsignmentPurchase) {
      damagedCheckInvoiceIds.push(inv.id);
    }
  }

  const damagedDeductionByInvoiceId = new Map<number, Decimal>();
  if (damagedCheckInvoiceIds.length > 0) {
    const damagedItems = await dbOrTx
      .select({
        invoiceId: invoiceItems.invoiceId,
        baseQuantity: invoiceItems.baseQuantity,
        returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
        returnedRestockedBaseQuantity:
          invoiceItems.returnedRestockedBaseQuantity,
        lineCost: invoiceItems.lineCost,
      })
      .from(invoiceItems)
      .innerJoin(
        productVariants,
        eq(productVariants.id, invoiceItems.variantId),
      )
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          inArray(invoiceItems.invoiceId, damagedCheckInvoiceIds),
          eq(invoiceItems.isGift, false),
          eq(products.isConsignment, true),
          sql`${products.consignorId} IS NOT NULL`,
          sql`COALESCE(${invoiceItems.returnedBaseQuantity}, 0) > COALESCE(${invoiceItems.returnedRestockedBaseQuantity}, 0)`,
        ),
      );
    for (const item of damagedItems) {
      const invId = Number(item.invoiceId);
      const baseQty = Number(item.baseQuantity ?? 0);
      if (baseQty <= 0) continue;
      const retQty = Math.min(baseQty, Number(item.returnedBaseQuantity ?? 0));
      const restockedQty = Math.min(
        retQty,
        Number(item.returnedRestockedBaseQuantity ?? 0),
      );
      const damagedQty = retQty - restockedQty;
      if (damagedQty <= 0) continue;
      const lineCostD = money(item.lineCost ?? "0");
      const damagedShareD =
        damagedQty >= baseQty
          ? round2(lineCostD)
          : round2(lineCostD.times(damagedQty).div(baseQty));
      const prev = damagedDeductionByInvoiceId.get(invId) ?? money(0);
      damagedDeductionByInvoiceId.set(invId, prev.plus(damagedShareD));
    }
  }

  for (const inv of headerList) {
    let workOrderDelivered = true;
    let woDeliveredAt: Date | null = null;
    if (inv.sourceType === "WORKORDER") {
      const wo = woByInvoiceId.get(inv.id);
      if (wo) {
        workOrderDelivered = wo.status === "DELIVERED";
        woDeliveredAt = wo.deliveredAt;
      } else if (inv.status === "CANCELLED" || inv.status === "RETURNED") {
        workOrderDelivered = false;
      }
    }

    const consignments = consignmentsByInvoiceId.get(inv.id) ?? [];
    let hasUnsettledDelivery = false;
    let isReturnedDelivery = false;
    let latestConsignmentCompletedAt: Date | null = null;

    if (consignments.length > 0) {
      const anyInFlight = consignments.some(
        (c) =>
          c.parcelStatus === "ASSIGNED" ||
          c.parcelStatus === "ACCEPTED" ||
          c.parcelStatus === "PICKED_UP" ||
          c.parcelStatus === "OUT_FOR_DELIVERY" ||
          c.moneyStatus === "UNSETTLED" ||
          c.moneyStatus === "PARTIAL",
      );
      const settledConsignments = consignments.filter(
        (c) =>
          (c.parcelStatus === "DELIVERED" &&
            (c.moneyStatus === "SETTLED" ||
              c.moneyStatus === "NOT_APPLICABLE")) ||
          (!anyInFlight &&
            c.status === "DELIVERED" &&
            c.moneyStatus === "SETTLED"),
      );
      const anyDeliveredAndSettled = settledConsignments.length > 0;

      if (anyInFlight || !anyDeliveredAndSettled) {
        hasUnsettledDelivery = true;
      }
      if (
        !anyDeliveredAndSettled &&
        !anyInFlight &&
        consignments.every(
          (c) => c.parcelStatus === "RETURNED" || c.parcelStatus === "FAILED",
        )
      ) {
        isReturnedDelivery = true;
      }

      const tsSource =
        settledConsignments.length > 0 ? settledConsignments : consignments;
      for (const c of tsSource) {
        const candidateTs = c.settledAt ?? c.courierDeliveredAt ?? null;
        if (
          candidateTs &&
          (!latestConsignmentCompletedAt ||
            candidateTs.getTime() > latestConsignmentCompletedAt.getTime())
        ) {
          latestConsignmentCompletedAt = candidateTs;
        }
      }
    } else if (inv.sourceType === "ONLINE") {
      const ooStatus = onlineStatusByInvoiceId.get(inv.id);
      if (ooStatus === "CANCELLED") {
        isReturnedDelivery = true;
      } else if (ooStatus != null && ooStatus !== "DELIVERED") {
        hasUnsettledDelivery = true;
      }
    }

    const { remainingDocTotal, netSaleD, deliveryFeeD } =
      computeNetSaleFromHeader(inv);
    const ledgerRows = ledgerByInvoiceId.get(inv.id) ?? [];

    let hasSaleEntry = false;
    let hasExplicitDeliveryExpense = false;
    let profitD = money(0);
    for (const row of ledgerRows) {
      if (row.entryType === "SALE" && row.supplierId == null) {
        hasSaleEntry = true;
        profitD = profitD.plus(money(row.profit));
      } else if (row.entryType === "RETURN" && row.supplierId == null) {
        profitD = profitD.plus(money(row.profit));
      } else if (
        row.entryType === "ADJUST" &&
        row.dedupeKey != null &&
        (row.dedupeKey.startsWith("ADJUST:IQD:") ||
          row.dedupeKey.startsWith("WO-RETRO-COGS:"))
      ) {
        if (row.dedupeKey.startsWith("WO-RETRO-COGS:")) {
          const retroProfit = money(row.profit);
          profitD = retroProfit.isZero()
            ? profitD.minus(money(row.cost))
            : profitD.plus(retroProfit);
        } else {
          profitD = profitD.plus(money(row.profit));
        }
      } else if (row.entryType === "PURCHASE" && row.purchaseOrderId == null) {
        profitD = profitD.minus(money(row.cost));
      } else if (row.entryType === "GIFT_OUT") {
        profitD = profitD.plus(money(row.profit));
      } else if (row.entryType === "DELIVERY_FEE") {
        hasExplicitDeliveryExpense = true;
        profitD = profitD.minus(money(row.cost));
      }
    }

    if (!hasSaleEntry) {
      profitD = remainingDocTotal.lte(0)
        ? money(0)
        : round2(
            netSaleD
              .minus(money(inv.costTotal ?? "0"))
              .plus(money(inv.cashRoundingAdjustment ?? "0")),
          );
    } else {
      const damagedDeduction = damagedDeductionByInvoiceId.get(inv.id);
      if (damagedDeduction && damagedDeduction.gt(0)) {
        profitD = profitD.minus(damagedDeduction);
      }
    }

    if (
      hasSaleEntry &&
      deliveryFeeD.gt(0) &&
      remainingDocTotal.gt(0) &&
      !hasExplicitDeliveryExpense
    ) {
      profitD = profitD.minus(deliveryFeeD);
    }

    const completionDate = [
      inv.invoiceDate,
      inv.paymentDate,
      woDeliveredAt,
      latestConsignmentCompletedAt,
    ].reduce<Date>((latest, candidate) => {
      if (!candidate) return latest;
      return candidate.getTime() > latest.getTime() ? candidate : latest;
    }, inv.invoiceDate ?? new Date());

    const invoiceDateStr = toDateStr(inv.invoiceDate);
    const invoiceDateMonth = invoiceDateStr.slice(0, 7);
    const completionMonth = toDateStr(completionDate).slice(0, 7);

    result.set(inv.id, {
      fact: {
        invoiceId: inv.id,
        branchId: inv.branchId,
        invoiceStatus: inv.status,
        sourceType: inv.sourceType,
        workOrderDelivered,
        hasUnsettledDelivery,
        isReturnedDelivery,
        netSaleAmount: toDbMoney(netSaleD),
        realizedProfit: toDbMoney(round2(profitD)),
      },
      invoiceNumber: inv.invoiceNumber,
      invoiceDateStr,
      invoiceDateMonth,
      completionMonth,
    });
  }

  return result;
}

export async function buildInvoiceSadaqahFactTx(
  tx: DB | Tx,
  invoiceId: number,
): Promise<BuiltInvoiceSadaqahFact | null> {
  const map = await buildInvoiceSadaqahFactsBatchTx(tx, [invoiceId]);
  return map.get(Number(invoiceId)) ?? null;
}

/**
 * استرجاع معرفات الفواتير المرشحة لإتمام البيع/التوريد في شهر محدد باستعلامات نطاقية مفهرسة (Sargable)
 * دون أي مغلفات COALESCE تعطّل فهارس `idx_invoice_branch_status_date` و`idx_invoice_date_status`،
 * وبشرط صارم أن تكون الفاتورة صادرة في `2026-11-01` فصاعداً.
 */
export async function collectMonthCandidateInvoiceIdsTx(
  dbOrTx: DB | Tx,
  opts: {
    month: string;
    branchId?: number | null;
    paidOnly?: boolean;
    minNetSaleAmount?: Decimal | null;
  },
): Promise<number[]> {
  if (opts.month < SADAQAH_EFFECTIVE_START_MONTH) return [];
  const [y, m] = opts.month.split("-").map(Number);
  const start = new Date(Date.UTC(y!, m! - 1, 1, 0, 0, 0));
  const endExclusive = new Date(Date.UTC(y!, m!, 1, 0, 0, 0));
  const effectiveInvoiceStart =
    start.getTime() < SYSTEM_START_UTC.getTime() ? SYSTEM_START_UTC : start;

  const baseInvFilters = [
    gte(invoices.invoiceDate, SYSTEM_START_UTC),
    lt(invoices.invoiceDate, endExclusive),
    ...(opts.paidOnly ? [eq(invoices.status, "PAID")] : []),
    ...(opts.branchId != null ? [eq(invoices.branchId, opts.branchId)] : []),
    ...(opts.minNetSaleAmount != null
      ? [
          sql`(${invoices.total} - COALESCE(${invoices.returnedTotal}, 0) - COALESCE(${invoices.deliveryFee}, 0)) > ${toDbMoney(opts.minNetSaleAmount)}`,
        ]
      : []),
  ];

  const idSet = new Set<number>();

  // 1) فواتير صدرت خلال الشهر نفسه (>= 2026-11-01)
  const issuedRows = await dbOrTx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        ...(opts.branchId != null
          ? [eq(invoices.branchId, opts.branchId)]
          : []),
        ...(opts.paidOnly ? [eq(invoices.status, "PAID")] : []),
        gte(invoices.invoiceDate, effectiveInvoiceStart),
        lt(invoices.invoiceDate, endExclusive),
        ...(opts.minNetSaleAmount != null
          ? [
              sql`(${invoices.total} - COALESCE(${invoices.returnedTotal}, 0) - COALESCE(${invoices.deliveryFee}, 0)) > ${toDbMoney(opts.minNetSaleAmount)}`,
            ]
          : []),
      ),
    );
  for (const r of issuedRows) idSet.add(Number(r.id));

  // 2) فواتير آجلة (>= 2026-11-01) سُدّدت خلال هذا الشهر
  const paidRows = await dbOrTx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        gte(invoices.paymentDate, start),
        lt(invoices.paymentDate, endExclusive),
        ...baseInvFilters,
      ),
    );
  for (const r of paidRows) idSet.add(Number(r.id));

  // 3) شحنات توصيل لفواتير (>= 2026-11-01) تم تسليمها أو توريد مبالغها في هذا الشهر
  const deliveryRows = await dbOrTx
    .select({ id: invoices.id })
    .from(deliveryConsignments)
    .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
    .where(
      and(
        ne(deliveryConsignments.parcelStatus, "CANCELLED"),
        or(
          and(
            gte(deliveryConsignments.settledAt, start),
            lt(deliveryConsignments.settledAt, endExclusive),
          ),
          and(
            gte(deliveryConsignments.courierDeliveredAt, start),
            lt(deliveryConsignments.courierDeliveredAt, endExclusive),
          ),
        ),
        ...baseInvFilters,
      ),
    );
  for (const r of deliveryRows) idSet.add(Number(r.id));

  // 4) أوامر شغل لفواتير (>= 2026-11-01) سُلّمت فعلياً في هذا الشهر
  const woRows = await dbOrTx
    .select({ id: invoices.id })
    .from(workOrders)
    .innerJoin(invoices, eq(invoices.id, workOrders.invoiceId))
    .where(
      and(
        gte(workOrders.deliveredAt, start),
        lt(workOrders.deliveredAt, endExclusive),
        ...baseInvFilters,
      ),
    );
  for (const r of woRows) idSet.add(Number(r.id));

  return Array.from(idSet).sort((a, b) => a - b);
}

/**
 * الخطاف الذرّي الموحد لمزامنة استقطاع الصدقة الجارية على مستوى الفاتورة.
 *
 * - إذا لم تكن هناك قاعدة صدقة مفعّلة ولا يوجد تخصيص سابق للفاتورة: خروج فوري بصفر كتابات
 *   (صفر أثر جانبي على الفواتير والاختبارات حين تكون القاعدة غير مفعلة).
 * - إذا استوفت الفاتورة شروط تمام البيع والعتبة وحماية الربح: يقيد فرق الاستحقاق في الدفتر.
 * - إذا عادت الفاتورة/الطلب في شهر مفتوح لم يُصرف مسيّره: يعكس الاستحقاق فوراً.
 * - إذا عادت الفاتورة بعد صرف مسيّر شهرها الأصلي (`DISBURSED`): يحفظ مسيّر الشهر المصروف
 *   كما هو، ويسجل رصيداً مسترداً مرحّلاً (`sadaqahCarryovers`) يُخصم من مسيّر الشهر القادم.
 */
type RuleAuditSnapshot = {
  rule: ActiveSadaqahRuleRow | null;
  maxInvoiceIdBeforeChange: number;
  retroactiveCurrentMonth: boolean;
  retroactiveMonth: string | null;
};

async function loadRuleAuditHistoryMapTx(
  tx: Tx,
  rules: readonly ActiveSadaqahRuleRow[],
): Promise<Map<number, RuleAuditSnapshot[]>> {
  const map = new Map<number, RuleAuditSnapshot[]>();
  const multiVersionRules = rules.filter((r) => r.version > 1);
  if (multiVersionRules.length === 0) return map;

  const auditRows = await tx
    .select({
      entityId: auditLogs.entityId,
      newValue: auditLogs.newValue,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.entityType, "sadaqahRule"),
        inArray(
          auditLogs.entityId,
          multiVersionRules.map((r) => String(r.id)),
        ),
      ),
    )
    .orderBy(asc(auditLogs.id));

  for (const ar of auditRows) {
    const rId = Number(ar.entityId ?? 0);
    if (!rId || !ar.newValue || typeof ar.newValue !== "object") continue;
    const nv = ar.newValue as Record<string, unknown>;
    const baseRule = multiVersionRules.find((r) => r.id === rId);
    const isActiveVal = Boolean(nv.isActive);
    const snapRule: ActiveSadaqahRuleRow | null = isActiveVal
      ? {
          id: rId,
          name: baseRule?.name ?? "قاعدة الصدقة الجارية",
          isActive: true,
          mode:
            nv.mode === "FIXED_AMOUNT" ? "FIXED_AMOUNT" : "PROFIT_PERCENTAGE",
          minInvoiceAmount: String(nv.minInvoiceAmount ?? "0.00"),
          ratePercent: String(nv.ratePercent ?? "0.00"),
          fixedAmount: String(nv.fixedAmount ?? "0.00"),
          branchScopeId:
            nv.branchScopeId != null ? Number(nv.branchScopeId) : null,
          version: Number(nv.version ?? 1),
        }
      : null;
    let list = map.get(rId);
    if (!list) {
      list = [];
      map.set(rId, list);
    }
    list.push({
      rule: snapRule,
      maxInvoiceIdBeforeChange: Number(nv.maxInvoiceIdBeforeChange ?? 0),
      retroactiveCurrentMonth: Boolean(nv.retroactiveCurrentMonth),
      retroactiveMonth:
        typeof nv.retroactiveMonth === "string" ? nv.retroactiveMonth : null,
    });
  }
  return map;
}

function pickHistoricalRuleFromAudit(
  currentRule: ActiveSadaqahRuleRow | null,
  history: readonly RuleAuditSnapshot[] | undefined,
  invId: number,
  targetMonth?: string | null,
): ActiveSadaqahRuleRow | null {
  if (!currentRule || currentRule.version <= 1 || !history || history.length === 0) {
    return currentRule;
  }
  let baselineIdx = history.findIndex((h) => h.rule != null);
  if (baselineIdx < 0) return null;
  if (targetMonth) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const h = history[i]!;
      if (
        h.retroactiveCurrentMonth &&
        h.retroactiveMonth === targetMonth &&
        h.rule != null
      ) {
        baselineIdx = i;
        break;
      }
    }
  }
  let governedRule = history[baselineIdx]!.rule;
  for (let i = baselineIdx + 1; i < history.length; i += 1) {
    const change = history[i]!;
    const isRetroactiveForTargetMonth =
      change.retroactiveCurrentMonth &&
      targetMonth != null &&
      change.retroactiveMonth === targetMonth;
    if (
      !isRetroactiveForTargetMonth &&
      invId <= change.maxInvoiceIdBeforeChange
    ) {
      break;
    }
    governedRule = change.rule;
  }
  return governedRule;
}

export async function syncInvoiceSadaqahInTx(
  tx: Tx,
  invoiceId: number,
  actorUserId: number | null,
  options?: {
    effectiveDate?: Date;
    forceCurrentRule?: boolean;
    preloadedBuilt?: BuiltInvoiceSadaqahFact;
    preloadedRule?: ActiveSadaqahRuleRow | null;
  },
): Promise<void> {
  const [existing] = await tx
    .select()
    .from(sadaqahInvoiceAllocations)
    .where(eq(sadaqahInvoiceAllocations.invoiceId, invoiceId))
    .for("update")
    .limit(1);

  let preloadedHeaderMap: Map<number, InvoiceHeaderForSadaqah> | undefined;
  let resolvedRule: ActiveSadaqahRuleRow | null | undefined =
    options?.preloadedRule;

  // مسار الخروج الفوري للفواتير الجديدة (صفر استعلامات ربط للفواتير دون العتبة أو غير المسددة أو السابقة لـ 2026-11-01)
  if (!existing && !options?.preloadedBuilt) {
    if (
      resolvedRule === undefined &&
      !(await hasAnyActiveSadaqahRuleTx(tx))
    ) {
      return;
    }
    const [invRow] = await tx
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        branchId: invoices.branchId,
        sourceType: invoices.sourceType,
        status: invoices.status,
        total: invoices.total,
        returnedTotal: invoices.returnedTotal,
        deliveryFee: invoices.deliveryFee,
        costTotal: invoices.costTotal,
        cashRoundingAdjustment: invoices.cashRoundingAdjustment,
        invoiceDate: invoices.invoiceDate,
        paymentDate: invoices.paymentDate,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    if (!invRow) return;

    const invDateStr = toDateStr(invRow.invoiceDate);
    // شرط حاسم: الفواتير الصادرة قبل 2026-11-01 مستبعدة تماماً حتى لو حُصّلت أو وُرّدت لاحقاً
    if (
      invDateStr < SADAQAH_EFFECTIVE_START_DATE ||
      invRow.status !== "PAID"
    ) {
      return;
    }

    if (resolvedRule === undefined) {
      resolvedRule = await readActiveSadaqahRuleTx(tx, Number(invRow.branchId));
    }
    if (!resolvedRule) {
      return;
    }

    const needsHistoricalReturnCheck =
      !options?.forceCurrentRule &&
      resolvedRule.version > 1 &&
      money(invRow.returnedTotal ?? "0").gt(0);

    if (!needsHistoricalReturnCheck) {
      const { netSaleD } = computeNetSaleFromHeader({
        total: String(invRow.total),
        returnedTotal:
          invRow.returnedTotal != null ? String(invRow.returnedTotal) : null,
        deliveryFee:
          invRow.deliveryFee != null ? String(invRow.deliveryFee) : null,
      });
      if (netSaleD.lte(money(resolvedRule.minInvoiceAmount))) {
        return;
      }
    }

    preloadedHeaderMap = new Map([
      [
        Number(invRow.id),
        {
          id: Number(invRow.id),
          invoiceNumber: invRow.invoiceNumber,
          branchId: Number(invRow.branchId),
          sourceType: invRow.sourceType,
          status: invRow.status,
          total: String(invRow.total),
          returnedTotal:
            invRow.returnedTotal != null ? String(invRow.returnedTotal) : null,
          deliveryFee:
            invRow.deliveryFee != null ? String(invRow.deliveryFee) : null,
          costTotal: invRow.costTotal != null ? String(invRow.costTotal) : null,
          cashRoundingAdjustment:
            invRow.cashRoundingAdjustment != null
              ? String(invRow.cashRoundingAdjustment)
              : null,
          invoiceDate: invRow.invoiceDate,
          paymentDate: invRow.paymentDate ?? null,
        },
      ],
    ]);
  }

  const built =
    options?.preloadedBuilt ??
    (
      await buildInvoiceSadaqahFactsBatchTx(
        tx,
        [invoiceId],
        preloadedHeaderMap,
      )
    ).get(Number(invoiceId)) ??
    null;
  if (!built) return;

  const nowDate = options?.effectiveDate ?? new Date();
  const baseCompletionMonth = built.completionMonth;

  const isPreEffectiveStart =
    built.invoiceDateStr < SADAQAH_EFFECTIVE_START_DATE ||
    built.invoiceDateMonth < SADAQAH_EFFECTIVE_START_MONTH ||
    baseCompletionMonth < SADAQAH_EFFECTIVE_START_MONTH;

  // لا تُحتسب الصدقة إطلاقاً لأي فاتورة صدرت قبل 2026-11-01 أو اكتمل بيعها قبل 2026-11
  if (!existing && isPreEffectiveStart) {
    return;
  }

  let candidateRule =
    resolvedRule !== undefined
      ? resolvedRule
      : await readActiveSadaqahRuleTx(tx, built.fact.branchId);
  if (
    !existing &&
    candidateRule &&
    !options?.forceCurrentRule &&
    options?.preloadedRule === undefined &&
    candidateRule.version > 1 &&
    money(preloadedHeaderMap?.get(invoiceId)?.returnedTotal ?? "0").gt(0)
  ) {
    const histMap = await loadRuleAuditHistoryMapTx(tx, [candidateRule]);
    candidateRule = pickHistoricalRuleFromAudit(
      candidateRule,
      histMap.get(candidateRule.id),
      invoiceId,
      baseCompletionMonth,
    );
  }
  const effectiveRule = candidateRule;
  if (!existing && !effectiveRule) {
    return;
  }

  // فحص هل دُفعت صدقة هذه الفاتورة فعلاً ضمن مسيّر شهري مصروف (DISBURSED) أو مصروف جزئياً؟
  let settledDisbursedRun: { id: number; month: string } | null = null;
  let partiallyPaidApprovedRun: {
    id: number;
    month: string;
    grossAllocated: string;
    netPayable: string;
    paidAmount: string;
  } | null = null;
  if (existing?.settledInRunId != null) {
    const [run] = await tx
      .select({
        id: sadaqahMonthlyRuns.id,
        month: sadaqahMonthlyRuns.month,
        status: sadaqahMonthlyRuns.status,
        grossAllocated: sadaqahMonthlyRuns.grossAllocated,
        netPayable: sadaqahMonthlyRuns.netPayable,
        paidAmount: sadaqahMonthlyRuns.paidAmount,
      })
      .from(sadaqahMonthlyRuns)
      .where(eq(sadaqahMonthlyRuns.id, Number(existing.settledInRunId)))
      .for("update")
      .limit(1);
    if (run && run.status === "DISBURSED") {
      settledDisbursedRun = { id: Number(run.id), month: run.month };
    } else if (
      run &&
      run.status === "APPROVED" &&
      money(run.paidAmount).gt(0)
    ) {
      partiallyPaidApprovedRun = {
        id: Number(run.id),
        month: run.month,
        grossAllocated: String(run.grossAllocated),
        netPayable: String(run.netPayable),
        paidAmount: String(run.paidAmount),
      };
    }
  }

  const lockedSettledRun = settledDisbursedRun ?? partiallyPaidApprovedRun;

  const netSaleNowD = money(built.fact.netSaleAmount);
  const profitNowD = money(built.fact.realizedProfit);
  const isVoidOrReturned =
    built.fact.invoiceStatus === "RETURNED" ||
    built.fact.invoiceStatus === "CANCELLED" ||
    built.fact.invoiceStatus === "SUPERSEDED" ||
    built.fact.isReturnedDelivery === true ||
    netSaleNowD.lte(0);
  const isIncomplete =
    built.fact.invoiceStatus !== "PAID" ||
    built.fact.workOrderDelivered === false ||
    built.fact.hasUnsettledDelivery === true;

  const prevAllocD = existing ? money(existing.allocatedAmount) : money(0);
  let evaluation = evaluateInvoiceSadaqah(built.fact, effectiveRule);

  // حارس عدم الأثر الرجعي وحماية المسيّرات المصروفة والصندوق المتجمع:
  // 1) الفواتير المرتبطة بمسيّر DISBURSED أو مصروف جزئياً لا تتأثر إطلاقاً بتعديل/إيقاف القاعدة لاحقاً؛
  //    فقط عودة الفاتورة أو انخفاض ربحها الفعلي يولّد استرداداً مرحّلاً (Carryover).
  // 2) الفواتير المقيّمة سابقاً في شهر مفتوح تحتفظ بتقييمها الأصلي ما لم تتغير الفاتورة نفسها
  //    أو يطلب المالك صراحةً إعادة التقييم (`forceCurrentRule: true`) مع قاعدة مفعلة.
  if (existing) {
    const sameFinancials =
      netSaleNowD.eq(money(existing.netSaleAmount)) &&
      profitNowD.eq(money(existing.realizedProfit));
    const wasIncompleteOrDropped =
      existing.status === "NOT_COMPLETED" ||
      existing.status === "RETURNED_DROPPED";

    // استرجاع معلمات القاعدة التاريخية التي حكمت التخصيص الأصلي (للحفاظ على نمط المبلغ الثابت وحماية الربح)
    const historicalRule: SadaqahRuleConfig | null =
      existing.ruleModeSnapshot != null
        ? {
            isActive: true,
            mode: existing.ruleModeSnapshot,
            minInvoiceAmount: String(existing.minInvoiceSnapshot ?? "0.00"),
            ratePercent: String(existing.ratePercentSnapshot ?? "0.00"),
            fixedAmount: String(
              existing.fixedAmountSnapshot ??
                (existing.ruleModeSnapshot === "FIXED_AMOUNT"
                  ? existing.allocatedAmount
                  : "0.00"),
            ),
            branchScopeId: null,
          }
        : effectiveRule
          ? { ...effectiveRule, isActive: true, branchScopeId: null }
          : null;

    if (isVoidOrReturned) {
      evaluation = {
        eligible: false,
        status: "RETURNED_DROPPED",
        allocatedAmount: "0.00",
        companyRetainedProfit: "0.00",
        sadaqahShareOfProfitPct: "0.00",
        companyShareOfProfitPct: "0.00",
        reasonAr: "سقط استحقاق الصدقة بسبب إرجاع الفاتورة أو إلغائها.",
      };
    } else if (!lockedSettledRun && isPreEffectiveStart) {
      evaluation = {
        eligible: false,
        status: "RETURNED_DROPPED",
        allocatedAmount: "0.00",
        companyRetainedProfit: toDbMoney(Decimal.max(0, profitNowD)),
        sadaqahShareOfProfitPct: "0.00",
        companyShareOfProfitPct: profitNowD.gt(0) ? "100.00" : "0.00",
        reasonAr: `مستبعدة لأن تاريخ إصدار الفاتورة يسبق بدء سريان المنظومة (${SADAQAH_EFFECTIVE_START_DATE}).`,
      };
    } else if (isIncomplete) {
      evaluation = {
        eligible: false,
        status: "NOT_COMPLETED",
        allocatedAmount: "0.00",
        companyRetainedProfit: toDbMoney(Decimal.max(0, profitNowD)),
        sadaqahShareOfProfitPct: "0.00",
        companyShareOfProfitPct: profitNowD.gt(0) ? "100.00" : "0.00",
        reasonAr: "الفاتورة لم تعد تامة البيع والتسليم.",
      };
    } else if (profitNowD.lte(0)) {
      evaluation = {
        eligible: false,
        status: "PROTECTED_ZERO",
        allocatedAmount: "0.00",
        companyRetainedProfit: "0.00",
        sadaqahShareOfProfitPct: "0.00",
        companyShareOfProfitPct: "0.00",
        reasonAr: "حماية الربح: صافي ربح الفاتورة غير موجب فلا يُقتطع منها شيء.",
      };
    } else if (lockedSettledRun || !effectiveRule) {
      if (sameFinancials || prevAllocD.lte(0)) {
        return;
      }
      // مرتجع جزئي بعد صرف المسيّر أو أثناء إيقاف القاعدة: نعيد فحص العتبة وحماية الربح وفق القاعدة التاريخية حتى لو لم ينخفض الهامش (مرتجع بسعر الكلفة)
      if (historicalRule) {
        const reEval = evaluateInvoiceSadaqah(built.fact, historicalRule);
        const cappedAlloc = Decimal.min(
          prevAllocD,
          money(reEval.allocatedAmount),
        );
        if (cappedAlloc.gte(prevAllocD)) {
          return;
        }
        evaluation = {
          ...reEval,
          eligible: cappedAlloc.gt(0),
          status: cappedAlloc.gt(0)
            ? "ELIGIBLE_ACCRUED"
            : reEval.status === "ELIGIBLE_ACCRUED"
              ? "PROTECTED_ZERO"
              : reEval.status,
          allocatedAmount: toDbMoney(cappedAlloc),
          companyRetainedProfit: toDbMoney(
            round2(profitNowD.minus(cappedAlloc)),
          ),
        };
      } else {
        if (profitNowD.gte(money(existing.realizedProfit))) {
          return;
        }
        const prevProfitD = money(existing.realizedProfit);
        const scaledAlloc =
          prevProfitD.gt(0) && prevAllocD.gt(0)
            ? Decimal.min(
                prevAllocD,
                round2(prevAllocD.times(profitNowD).div(prevProfitD)),
              )
            : money(0);
        evaluation = {
          eligible: scaledAlloc.gt(0),
          status: scaledAlloc.gt(0) ? "ELIGIBLE_ACCRUED" : "PROTECTED_ZERO",
          allocatedAmount: toDbMoney(scaledAlloc),
          companyRetainedProfit: toDbMoney(
            round2(profitNowD.minus(scaledAlloc)),
          ),
          sadaqahShareOfProfitPct: "0.00",
          companyShareOfProfitPct: "100.00",
          reasonAr: "تعديل استحقاق الصدقة تبعاً لمرتجع جزئي.",
        };
      }
    } else if (!options?.forceCurrentRule) {
      if (sameFinancials && !wasIncompleteOrDropped) {
        return;
      }
      // إذا كانت الفاتورة المكتملة محمية مسبقاً بصفر/تحت العتبة وانخفضت بمرتجع جزئي، تظل محمية بصفر دون أثر رجعي لقاعدة جديدة
      if (
        !wasIncompleteOrDropped &&
        existing.status !== "ELIGIBLE_ACCRUED" &&
        profitNowD.lte(money(existing.realizedProfit)) &&
        netSaleNowD.lte(money(existing.netSaleAmount))
      ) {
        return;
      }
      // في التعديلات والمرتجعات الجزئية العادية داخل الشهر المفتوح (بدون تفعيل خيار الأثر الرجعي)، نطبق القاعدة التاريخية المحفوظة للفاتورة
      if (
        !wasIncompleteOrDropped &&
        existing.ruleModeSnapshot != null &&
        historicalRule
      ) {
        evaluation = evaluateInvoiceSadaqah(built.fact, historicalRule);
      }
    }
  }

  const newAllocD = money(evaluation.allocatedAmount);
  const deltaD = round2(newAllocD.minus(prevAllocD));

  // إذا كان الشهر الأصلي قد صُرف مسيّره فعلاً (كلياً أو جزئياً)، لا نرفع التخصيص التاريخي بعد الصرف،
  // وإذا انخفض أو سقط التخصيص بسبب مرتجع/إلغاء نخصم غير المصروف أولاً ونسجّل الفائض المنصرف Carryover للشهر القادم!
  if (settledDisbursedRun) {
    if (deltaD.lt(0)) {
      const absReversal = round2(deltaD.abs());
      const nextRev = Number(existing!.revision) + 1;
      const entryId = await postSadaqahReversalEntryTx(tx, {
        branchId: built.fact.branchId,
        invoiceId,
        revision: nextRev,
        absAmount: absReversal,
        createdBy: actorUserId,
        entryDate: nowDate,
        notes: `استرداد صدقة فاتورة ${built.invoiceNumber} بعد الصرف — ترحيل مقاصة للشهر القادم`,
      });
      await tx.insert(sadaqahCarryovers).values({
        invoiceId,
        branchId: built.fact.branchId,
        originRunId: settledDisbursedRun.id,
        originMonth: settledDisbursedRun.month,
        deltaAmount: toDbMoney(absReversal),
        appliedAmount: "0.00",
        appliedInRunId: null,
        accountingEntryId: entryId,
        reason: `عودة/إلغاء الفاتورة ${built.invoiceNumber} بعد صرف مسيّر شهر ${settledDisbursedRun.month}`,
        createdBy: actorUserId,
      });
      await tx
        .update(sadaqahInvoiceAllocations)
        .set({
          netSaleAmount: built.fact.netSaleAmount,
          realizedProfit: built.fact.realizedProfit,
          allocatedAmount: toDbMoney(newAllocD),
          status: evaluation.status,
          lastAccountingEntryId: entryId,
          revision: nextRev,
          reasonSnapshot: evaluation.reasonAr.slice(0, 500),
        })
        .where(eq(sadaqahInvoiceAllocations.id, Number(existing!.id)));
    }
    return;
  }

  if (partiallyPaidApprovedRun) {
    if (deltaD.lt(0)) {
      const absReversal = round2(deltaD.abs());
      const nextRev = Number(existing!.revision) + 1;
      const entryId = await postSadaqahReversalEntryTx(tx, {
        branchId: built.fact.branchId,
        invoiceId,
        revision: nextRev,
        absAmount: absReversal,
        createdBy: actorUserId,
        entryDate: nowDate,
        notes: `عكس/استرداد صدقة فاتورة ${built.invoiceNumber} أثناء مسيّر مصروف جزئياً`,
      });
      const paidD = round2(money(partiallyPaidApprovedRun.paidAmount));
      const curNetD = round2(money(partiallyPaidApprovedRun.netPayable));
      const curGrossD = round2(money(partiallyPaidApprovedRun.grossAllocated));
      const unpaidRoomD = Decimal.max(0, round2(curNetD.minus(paidD)));
      const absorbByUnpaidD = Decimal.min(absReversal, unpaidRoomD);
      const overpaidCarryD = round2(absReversal.minus(absorbByUnpaidD));
      const nextNetD = round2(curNetD.minus(absorbByUnpaidD));
      const nextGrossD = Decimal.max(0, round2(curGrossD.minus(absReversal)));
      const nextRunStatus = nextNetD.lte(paidD) ? "DISBURSED" : "APPROVED";

      await tx
        .update(sadaqahMonthlyRuns)
        .set({
          grossAllocated: toDbMoney(nextGrossD),
          netPayable: toDbMoney(nextNetD),
          status: nextRunStatus,
        })
        .where(eq(sadaqahMonthlyRuns.id, partiallyPaidApprovedRun.id));

      if (overpaidCarryD.gt(0)) {
        await tx.insert(sadaqahCarryovers).values({
          invoiceId,
          branchId: built.fact.branchId,
          originRunId: partiallyPaidApprovedRun.id,
          originMonth: partiallyPaidApprovedRun.month,
          deltaAmount: toDbMoney(overpaidCarryD),
          appliedAmount: "0.00",
          appliedInRunId: null,
          accountingEntryId: entryId,
          reason: `عودة/إلغاء الفاتورة ${built.invoiceNumber} بما يتجاوز المتبقي غير المصروف من مسيّر شهر ${partiallyPaidApprovedRun.month}`,
          createdBy: actorUserId,
        });
      }

      await tx
        .update(sadaqahInvoiceAllocations)
        .set({
          netSaleAmount: built.fact.netSaleAmount,
          realizedProfit: built.fact.realizedProfit,
          allocatedAmount: toDbMoney(newAllocD),
          status: evaluation.status,
          settledInRunId:
            newAllocD.gt(0) || overpaidCarryD.gt(0) || nextRunStatus === "DISBURSED"
              ? partiallyPaidApprovedRun.id
              : null,
          lastAccountingEntryId: entryId,
          revision: nextRev,
          reasonSnapshot: evaluation.reasonAr.slice(0, 500),
        })
        .where(eq(sadaqahInvoiceAllocations.id, Number(existing!.id)));

      await reconcileCompanyRunInterbranchLedgerTx(
        tx,
        partiallyPaidApprovedRun.id,
        actorUserId,
      );
    }
    return;
  }

  // لا نكتب صفاً صفرياً غير مؤهل للفواتير التي لم يسبق لها استحقاق لتفادي تضخم الجدول
  // إلا إذا كانت الفاتورة تامة البيع فوق العتبة وحماها صمام الربح (PROTECTED_ZERO) لتظهر بشفافية في الكشف!
  if (
    !existing &&
    newAllocD.isZero() &&
    evaluation.status !== "PROTECTED_ZERO"
  ) {
    return;
  }

  const nextRevision = existing ? Number(existing.revision) + 1 : 1;
  let lastEntryId = existing?.lastAccountingEntryId ?? null;

  if (deltaD.gt(0)) {
    lastEntryId = await postSadaqahAccrualEntryTx(tx, {
      branchId: built.fact.branchId,
      invoiceId,
      revision: nextRevision,
      amount: deltaD,
      createdBy: actorUserId,
      entryDate: nowDate,
      notes: `استقطاع صدقة جارية تلقائي — فاتورة ${built.invoiceNumber}`,
    });
  } else if (deltaD.lt(0)) {
    lastEntryId = await postSadaqahReversalEntryTx(tx, {
      branchId: built.fact.branchId,
      invoiceId,
      revision: nextRevision,
      absAmount: round2(deltaD.abs()),
      createdBy: actorUserId,
      entryDate: nowDate,
      notes: `عكس/تعديل استقطاع صدقة — فاتورة ${built.invoiceNumber}`,
    });
  }

  // تحديد شهر الاستحقاق:
  // - إذا كان التخصيص مرتبطاً بمسيّر معتمد غير مصروف ويحمل رصيداً سابقاً يبقى في شهره،
  // - أما الاستحقاقات الجديدة أو غير المرتبطة بمسيّر فتُسند إلى شهر تمام البيع/التحصيل المفتوح القابل للصرف.
  const preferredAccrualMonth =
    existing && prevAllocD.gt(0)
      ? existing.accrualMonth
      : baseCompletionMonth;
  const accrualMonth =
    existing?.settledInRunId != null && prevAllocD.gt(0)
      ? existing.accrualMonth
      : await resolveOpenAccrualMonthTx(
          tx,
          preferredAccrualMonth,
          built.fact.branchId,
        );

  if (!existing) {
    const res = await tx.insert(sadaqahInvoiceAllocations).values({
      invoiceId,
      branchId: built.fact.branchId,
      ruleId: effectiveRule?.id ?? null,
      ruleVersion: effectiveRule?.version ?? null,
      ruleModeSnapshot: effectiveRule?.mode ?? null,
      minInvoiceSnapshot: effectiveRule?.minInvoiceAmount ?? null,
      ratePercentSnapshot: effectiveRule?.ratePercent ?? null,
      fixedAmountSnapshot: effectiveRule?.fixedAmount ?? null,
      accrualMonth,
      netSaleAmount: built.fact.netSaleAmount,
      realizedProfit: built.fact.realizedProfit,
      allocatedAmount: toDbMoney(newAllocD),
      status: evaluation.status,
      settledInRunId: null,
      lastAccountingEntryId: lastEntryId,
      revision: 1,
      reasonSnapshot: evaluation.reasonAr.slice(0, 500),
    });
    extractInsertId(res);
  } else {
    const shouldRefreshRuleSnapshot =
      effectiveRule != null &&
      (options?.forceCurrentRule === true ||
        existing.ruleModeSnapshot == null ||
        existing.status === "NOT_COMPLETED" ||
        existing.status === "RETURNED_DROPPED");
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({
        ruleId: shouldRefreshRuleSnapshot ? effectiveRule.id : existing.ruleId,
        ruleVersion: shouldRefreshRuleSnapshot
          ? effectiveRule.version
          : existing.ruleVersion,
        ruleModeSnapshot: shouldRefreshRuleSnapshot
          ? effectiveRule.mode
          : existing.ruleModeSnapshot,
        minInvoiceSnapshot: shouldRefreshRuleSnapshot
          ? effectiveRule.minInvoiceAmount
          : existing.minInvoiceSnapshot,
        ratePercentSnapshot: shouldRefreshRuleSnapshot
          ? effectiveRule.ratePercent
          : existing.ratePercentSnapshot,
        fixedAmountSnapshot: shouldRefreshRuleSnapshot
          ? effectiveRule.fixedAmount
          : existing.fixedAmountSnapshot,
        accrualMonth,
        netSaleAmount: built.fact.netSaleAmount,
        realizedProfit: built.fact.realizedProfit,
        allocatedAmount: toDbMoney(newAllocD),
        status: evaluation.status,
        // إذا كان مربوطاً بمسودة غير مصروفة وسقط استحقاقه نحرر الربط
        settledInRunId: newAllocD.gt(0) ? existing.settledInRunId : null,
        lastAccountingEntryId: lastEntryId,
        revision: deltaD.isZero() ? existing.revision : nextRevision,
        reasonSnapshot: evaluation.reasonAr.slice(0, 500),
      })
      .where(eq(sadaqahInvoiceAllocations.id, Number(existing.id)));
  }
}

/**
 * فحص ومزامنة جميع فواتير الشهر المحدد قبل تجميع مسيّر الصدقة الشهري،
 * لضمان التقاط أي فاتورة تامة البيع أو مرتجع لم يُحدّث بعد.
 */
export async function reconcileMonthSadaqahPoolInTx(
  tx: Tx,
  month: string,
  actorUserId: number | null,
  branchId?: number | null,
  options?: { forceCurrentRule?: boolean; initialActivationBackfill?: boolean },
): Promise<void> {
  if (month < SADAQAH_EFFECTIVE_START_MONTH) {
    return;
  }

  const [y, m] = month.split("-").map(Number);

  // قراءة القواعد الفعالة مرة واحدة في الذاكرة لتجنب تكرار الاستعلام لكل فاتورة
  const allRules = await tx
    .select()
    .from(sadaqahRules)
    .orderBy(desc(sadaqahRules.id));
  let companyActiveRule: ActiveSadaqahRuleRow | null = null;
  const latestBranchRuleByBranchId = new Map<
    number,
    ActiveSadaqahRuleRow | null
  >();
  for (const r of allRules) {
    const mapped: ActiveSadaqahRuleRow = {
      id: Number(r.id),
      name: r.name,
      isActive: r.isActive,
      mode: r.mode,
      minInvoiceAmount: String(r.minInvoiceAmount),
      ratePercent: String(r.ratePercent),
      fixedAmount: String(r.fixedAmount),
      branchScopeId: r.branchScopeId != null ? Number(r.branchScopeId) : null,
      version: Number(r.version),
    };
    if (mapped.branchScopeId == null) {
      if (!companyActiveRule && mapped.isActive) {
        companyActiveRule = mapped;
      }
    } else if (!latestBranchRuleByBranchId.has(mapped.branchScopeId)) {
      latestBranchRuleByBranchId.set(
        mapped.branchScopeId,
        mapped.isActive ? mapped : null,
      );
    }
  }

  const resolveRuleForBranch = (bId: number): ActiveSadaqahRuleRow | null => {
    if (latestBranchRuleByBranchId.has(bId)) {
      return latestBranchRuleByBranchId.get(bId) ?? null;
    }
    return companyActiveRule;
  };

  const activeRulesList: ActiveSadaqahRuleRow[] = [];
  if (branchId != null) {
    const r = resolveRuleForBranch(branchId);
    if (r) activeRulesList.push(r);
  } else {
    if (companyActiveRule) activeRulesList.push(companyActiveRule);
    for (const br of Array.from(latestBranchRuleByBranchId.values())) {
      if (br) activeRulesList.push(br);
    }
  }

  const ruleHistoryById =
    !options?.forceCurrentRule && !options?.initialActivationBackfill
      ? await loadRuleAuditHistoryMapTx(tx, activeRulesList)
      : new Map<number, RuleAuditSnapshot[]>();

  const resolveEffectiveRuleForUnallocated = (
    currentRule: ActiveSadaqahRuleRow | null,
    invId: number,
  ): ActiveSadaqahRuleRow | null => {
    if (
      !currentRule ||
      options?.forceCurrentRule ||
      options?.initialActivationBackfill ||
      currentRule.version <= 1
    ) {
      return currentRule;
    }
    return pickHistoricalRuleFromAudit(
      currentRule,
      ruleHistoryById.get(currentRule.id),
      invId,
      month,
    );
  };
  const anyRuleActive = activeRulesList.length > 0;
  const minThresholdAcrossActive = anyRuleActive
    ? activeRulesList.reduce<Decimal | null>((acc, r) => {
        const d = money(r.minInvoiceAmount);
        return acc == null || d.lt(acc) ? d : acc;
      }, null)
    : null;

  const existingAllocRows = await tx
    .select({
      invoiceId: sadaqahInvoiceAllocations.invoiceId,
      netSaleAmount: sadaqahInvoiceAllocations.netSaleAmount,
      realizedProfit: sadaqahInvoiceAllocations.realizedProfit,
      status: sadaqahInvoiceAllocations.status,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.accrualMonth, month),
        ...(branchId != null
          ? [eq(sadaqahInvoiceAllocations.branchId, branchId)]
          : []),
      ),
    );

  const existingByInvoiceId = new Map<
    number,
    { netSaleAmount: string; realizedProfit: string; status: string }
  >();
  const invoiceIdSet = new Set<number>();
  for (const row of existingAllocRows) {
    const invId = Number(row.invoiceId);
    invoiceIdSet.add(invId);
    existingByInvoiceId.set(invId, {
      netSaleAmount: String(row.netSaleAmount),
      realizedProfit: String(row.realizedProfit),
      status: row.status,
    });
  }

  if (anyRuleActive) {
    const candidateIds = await collectMonthCandidateInvoiceIdsTx(tx, {
      month,
      branchId,
      paidOnly: true,
      minNetSaleAmount: minThresholdAcrossActive,
    });
    for (const id of candidateIds) {
      invoiceIdSet.add(id);
    }
  }

  if (invoiceIdSet.size === 0) return;

  const todayMonth = toDateStr().slice(0, 7);
  const effectiveDate =
    month === todayMonth ? new Date() : new Date(Date.UTC(y!, m!, 0, 12, 0, 0));

  const sortedIds = Array.from(invoiceIdSet).sort((a, b) => a - b);
  const CHUNK_SIZE = 500;

  for (let offset = 0; offset < sortedIds.length; offset += CHUNK_SIZE) {
    const chunk = sortedIds.slice(offset, offset + CHUNK_SIZE);

    // جلب أي تخصيصات مسجلة في أشهر أخرى لهذه الدفعة لتجنب الكتابة المكررة
    const uncachedIds = chunk.filter((id) => !existingByInvoiceId.has(id));
    if (uncachedIds.length > 0) {
      const otherAllocs = await tx
        .select({
          invoiceId: sadaqahInvoiceAllocations.invoiceId,
          netSaleAmount: sadaqahInvoiceAllocations.netSaleAmount,
          realizedProfit: sadaqahInvoiceAllocations.realizedProfit,
          status: sadaqahInvoiceAllocations.status,
        })
        .from(sadaqahInvoiceAllocations)
        .where(inArray(sadaqahInvoiceAllocations.invoiceId, uncachedIds));
      for (const oa of otherAllocs) {
        existingByInvoiceId.set(Number(oa.invoiceId), {
          netSaleAmount: String(oa.netSaleAmount),
          realizedProfit: String(oa.realizedProfit),
          status: oa.status,
        });
      }
    }

    const factsMap = await buildInvoiceSadaqahFactsBatchTx(tx, chunk);
    for (const invId of chunk) {
      const built = factsMap.get(invId);
      if (!built) continue;
      const prev = existingByInvoiceId.get(invId);
      const rawBranchRule = resolveRuleForBranch(built.fact.branchId);
      const effectiveBranchRule = prev
        ? rawBranchRule
        : resolveEffectiveRuleForUnallocated(rawBranchRule, invId);

      if (!prev) {
        if (
          built.invoiceDateStr < SADAQAH_EFFECTIVE_START_DATE ||
          built.completionMonth !== month ||
          !effectiveBranchRule
        ) {
          continue;
        }
        const ev = evaluateInvoiceSadaqah(built.fact, effectiveBranchRule);
        if (
          money(ev.allocatedAmount).isZero() &&
          ev.status !== "PROTECTED_ZERO"
        ) {
          continue;
        }
      } else if (!options?.forceCurrentRule) {
        const sameFinancials =
          money(prev.netSaleAmount).eq(money(built.fact.netSaleAmount)) &&
          money(prev.realizedProfit).eq(money(built.fact.realizedProfit));
        const isStillComplete =
          built.fact.invoiceStatus === "PAID" &&
          built.fact.workOrderDelivered !== false &&
          built.fact.hasUnsettledDelivery !== true &&
          built.fact.isReturnedDelivery !== true;
        if (
          built.invoiceDateStr >= SADAQAH_EFFECTIVE_START_DATE &&
          sameFinancials &&
          isStillComplete &&
          (prev.status === "ELIGIBLE_ACCRUED" ||
            prev.status === "PROTECTED_ZERO")
        ) {
          continue;
        }
      }

      await syncInvoiceSadaqahInTx(tx, invId, actorUserId, {
        effectiveDate,
        forceCurrentRule: options?.forceCurrentRule,
        preloadedBuilt: built,
        preloadedRule: effectiveBranchRule,
      });
    }
  }
}
