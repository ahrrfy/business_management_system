import Decimal from "decimal.js";
import { and, desc, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
  accountingEntries,
  deliveryConsignments,
  invoiceItems,
  invoices,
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
import { SADAQAH_EFFECTIVE_START_MONTH } from "../../../shared/zakatSadaqahTerms";
import type { Tx } from "../../db";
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

export async function buildInvoiceSadaqahFactTx(
  tx: Tx,
  invoiceId: number,
): Promise<{
  fact: InvoiceSadaqahFact;
  invoiceNumber: string;
  invoiceDateMonth: string;
  completionMonth: string;
} | null> {
  const [inv] = await tx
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
  if (!inv) return null;

  let workOrderDelivered = true;
  let woDeliveredAt: Date | null = null;
  if (inv.sourceType === "WORKORDER") {
    const [wo] = await tx
      .select({
        status: workOrders.status,
        deliveredAt: workOrders.deliveredAt,
      })
      .from(workOrders)
      .where(eq(workOrders.invoiceId, invoiceId))
      .limit(1);
    if (wo) {
      workOrderDelivered = wo.status === "DELIVERED";
      woDeliveredAt = wo.deliveredAt ?? null;
    } else if (inv.status === "CANCELLED" || inv.status === "RETURNED") {
      workOrderDelivered = false;
    }
  }

  const consignments = await tx
    .select({
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      settledAt: deliveryConsignments.settledAt,
      courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
    })
    .from(deliveryConsignments)
    .where(
      and(
        eq(deliveryConsignments.invoiceId, invoiceId),
        ne(deliveryConsignments.parcelStatus, "CANCELLED"),
      ),
    );

  let hasUnsettledDelivery = false;
  let isReturnedDelivery = false;
  let latestConsignmentCompletedAt: Date | null = null;
  if (consignments.length > 0) {
    // إذا وُجدت شحنة غير ملغاة: يجب أن تكون آخر شحنة مسلمة وموردة بالكامل.
    const anyDeliveredAndSettled = consignments.some(
      (c) =>
        c.parcelStatus === "DELIVERED" &&
        (c.moneyStatus === "SETTLED" || c.moneyStatus === "NOT_APPLICABLE"),
    );
    const anyInFlight = consignments.some(
      (c) =>
        c.parcelStatus === "ASSIGNED" ||
        c.parcelStatus === "ACCEPTED" ||
        c.parcelStatus === "PICKED_UP" ||
        c.parcelStatus === "OUT_FOR_DELIVERY" ||
        c.moneyStatus === "UNSETTLED" ||
        c.moneyStatus === "PARTIAL",
    );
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
    for (const c of consignments) {
      const candidateTs = c.settledAt ?? c.courierDeliveredAt ?? null;
      if (
        candidateTs &&
        (!latestConsignmentCompletedAt ||
          candidateTs.getTime() > latestConsignmentCompletedAt.getTime())
      ) {
        latestConsignmentCompletedAt = candidateTs;
      }
    }
  }

  const totalD = money(inv.total);
  const returnedD = money(inv.returnedTotal ?? "0");
  const deliveryFeeD = money(inv.deliveryFee ?? "0");
  const remainingDocTotal = Decimal.max(0, round2(totalD.minus(returnedD)));
  // استبعاد أجرة التوصيل العابرة من صافي قيمة المبيعات لأغراض فحص العتبة
  const netSaleD = remainingDocTotal.lte(0)
    ? money(0)
    : Decimal.max(0, round2(remainingDocTotal.minus(deliveryFeeD)));

  const ledgerRows = await tx
    .select({
      entryType: accountingEntries.entryType,
      supplierId: accountingEntries.supplierId,
      purchaseOrderId: accountingEntries.purchaseOrderId,
      dedupeKey: accountingEntries.dedupeKey,
      profit: accountingEntries.profit,
      cost: accountingEntries.cost,
    })
    .from(accountingEntries)
    .where(eq(accountingEntries.invoiceId, invoiceId));

  let hasSaleEntry = false;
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
      row.dedupeKey.startsWith("ADJUST:IQD:")
    ) {
      profitD = profitD.plus(money(row.profit));
    } else if (row.entryType === "PURCHASE" && row.purchaseOrderId == null) {
      // كلفة بضاعة الأمانة المباعة على الفاتورة
      profitD = profitD.minus(money(row.cost));
    } else if (row.entryType === "GIFT_OUT") {
      // تكلفة البنود المهداة ضمن الفاتورة (سالبة الربح عند البيع وموجبة عند مرتجع الهدية)
      profitD = profitD.plus(money(row.profit));
    } else if (row.entryType === "DELIVERY_FEE") {
      // أجرة توصيل تحملتها الشركة على هذه الفاتورة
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
    // مرتجع بضاعة الأمانة التالف (restock=false): يعكس returnService كلفة الأمانة على invoiceId لأغراض العمولة
    // ثم يعيد إثباتها في قيد PURCHASE مستقل بلا invoiceId لأن المودِع لا يزال يستحق ثمنها وتتحمل الشركة التلف!
    const damagedConsignmentItems = await tx
      .select({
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
          eq(invoiceItems.invoiceId, invoiceId),
          eq(invoiceItems.isGift, false),
          eq(products.isConsignment, true),
          sql`${products.consignorId} IS NOT NULL`,
          sql`COALESCE(${invoiceItems.returnedBaseQuantity}, 0) > COALESCE(${invoiceItems.returnedRestockedBaseQuantity}, 0)`,
        ),
      );
    for (const item of damagedConsignmentItems) {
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
      profitD = profitD.minus(damagedShareD);
    }
  }
  // إذا استُهلكت أجرة الشحن كإيراد عابر على رأس الفاتورة ولم يقابلها قيد مصروف مستقل بعد،
  // نضمن ألا تُعد أجرة الشحن العابرة ربحاً وهمياً يرفع استقطاع الصدقة.
  if (hasSaleEntry && deliveryFeeD.gt(0) && remainingDocTotal.gt(0)) {
    const hasExplicitDeliveryExpense = ledgerRows.some(
      (r) => r.entryType === "DELIVERY_FEE",
    );
    if (!hasExplicitDeliveryExpense) {
      profitD = profitD.minus(deliveryFeeD);
    }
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
  const invoiceDateMonth = toDateStr(inv.invoiceDate).slice(0, 7);
  const completionMonth = toDateStr(completionDate).slice(0, 7);

  return {
    fact: {
      invoiceId: Number(inv.id),
      branchId: Number(inv.branchId),
      invoiceStatus: inv.status,
      sourceType: inv.sourceType,
      workOrderDelivered,
      hasUnsettledDelivery,
      isReturnedDelivery,
      netSaleAmount: toDbMoney(netSaleD),
      realizedProfit: toDbMoney(round2(profitD)),
    },
    invoiceNumber: inv.invoiceNumber,
    invoiceDateMonth,
    completionMonth,
  };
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
export async function syncInvoiceSadaqahInTx(
  tx: Tx,
  invoiceId: number,
  actorUserId: number | null,
  options?: { effectiveDate?: Date; forceCurrentRule?: boolean },
): Promise<void> {
  const [existing] = await tx
    .select()
    .from(sadaqahInvoiceAllocations)
    .where(eq(sadaqahInvoiceAllocations.invoiceId, invoiceId))
    .for("update")
    .limit(1);

  if (!existing && !(await hasAnyActiveSadaqahRuleTx(tx))) {
    return;
  }

  const built = await buildInvoiceSadaqahFactTx(tx, invoiceId);
  if (!built) return;

  const nowDate = options?.effectiveDate ?? new Date();
  const baseCompletionMonth = built.completionMonth;

  // لا تُحتسب الصدقة بأثر رجعي لأي فاتورة اكتمل بيعها قبل تاريخ بدء المنظومة الرسمي (2026-11)
  if (!existing && baseCompletionMonth < SADAQAH_EFFECTIVE_START_MONTH) {
    return;
  }

  const effectiveRule = await readActiveSadaqahRuleTx(tx, built.fact.branchId);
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
  options?: { forceCurrentRule?: boolean },
): Promise<void> {
  if (month < SADAQAH_EFFECTIVE_START_MONTH) {
    return;
  }

  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
  const endExclusive = new Date(Date.UTC(y, m, 1, 0, 0, 0));
  const systemStart = new Date(`${SADAQAH_EFFECTIVE_START_MONTH}-01T00:00:00Z`);

  const anyRuleActive =
    branchId != null
      ? (await readActiveSadaqahRuleTx(tx, branchId)) != null
      : await hasAnyActiveSadaqahRuleTx(tx);

  // نجمع الفواتير المسجلة في هذا الشهر + كافة فواتير الشهر التامة غير المقيدة بعد (بما فيها التحصيلات الآجلة المتأخرة)
  const existingAllocInvoices = await tx
    .select({ invoiceId: sadaqahInvoiceAllocations.invoiceId })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.accrualMonth, month),
        ...(branchId != null
          ? [eq(sadaqahInvoiceAllocations.branchId, branchId)]
          : []),
      ),
    );

  const invoiceIdSet = new Set<number>(
    existingAllocInvoices.map((r) => Number(r.invoiceId)),
  );

  if (anyRuleActive) {
    const monthInvoices = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .leftJoin(
        sadaqahInvoiceAllocations,
        eq(sadaqahInvoiceAllocations.invoiceId, invoices.id),
      )
      .where(
        and(
          or(
            and(
              gte(
                sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
                start,
              ),
              lt(
                sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
                endExclusive,
              ),
            ),
            and(
              eq(invoices.status, "PAID"),
              gte(invoices.invoiceDate, systemStart),
              lt(invoices.invoiceDate, endExclusive),
              or(
                isNull(sadaqahInvoiceAllocations.id),
                eq(sadaqahInvoiceAllocations.status, "NOT_COMPLETED"),
              ),
            ),
          ),
          ...(branchId != null ? [eq(invoices.branchId, branchId)] : []),
        ),
      );
    for (const row of monthInvoices) {
      invoiceIdSet.add(Number(row.id));
    }
  }

  // التاريخ المرجعي للقيد في حال كان الشهر تاريخياً ومفتوحاً هو آخر يوم في الشهر أو اليوم الحالي إن كنا داخل الشهر نفسه
  const todayMonth = toDateStr().slice(0, 7);
  const effectiveDate =
    month === todayMonth
      ? new Date()
      : new Date(Date.UTC(y, m, 0, 12, 0, 0));

  const sortedIds = Array.from(invoiceIdSet).sort((a, b) => a - b);
  for (const invId of sortedIds) {
    await syncInvoiceSadaqahInTx(tx, invId, actorUserId, {
      effectiveDate,
      forceCurrentRule: options?.forceCurrentRule,
    });
  }
}
