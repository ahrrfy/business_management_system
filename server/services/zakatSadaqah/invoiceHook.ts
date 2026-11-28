import Decimal from "decimal.js";
import { and, desc, eq, gte, lt, ne, sql } from "drizzle-orm";
import {
  accountingEntries,
  deliveryConsignments,
  invoices,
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
} from "./posting";

export interface ActiveSadaqahRuleRow extends SadaqahRuleConfig {
  id: number;
  name: string;
  version: number;
}

export async function readActiveSadaqahRuleTx(
  tx: Tx,
  branchId?: number | null,
): Promise<ActiveSadaqahRuleRow | null> {
  const rows = await tx
    .select()
    .from(sadaqahRules)
    .where(eq(sadaqahRules.isActive, true))
    .orderBy(desc(sadaqahRules.id))
    .limit(5);
  if (rows.length === 0) return null;
  const scoped =
    branchId != null
      ? rows.find((r) => r.branchScopeId != null && Number(r.branchScopeId) === Number(branchId)) ??
        rows.find((r) => r.branchScopeId == null)
      : rows[0];
  if (!scoped) return null;
  return {
    id: Number(scoped.id),
    name: scoped.name,
    isActive: scoped.isActive,
    mode: scoped.mode,
    minInvoiceAmount: String(scoped.minInvoiceAmount),
    ratePercent: String(scoped.ratePercent),
    fixedAmount: String(scoped.fixedAmount),
    branchScopeId: scoped.branchScopeId != null ? Number(scoped.branchScopeId) : null,
    version: Number(scoped.version),
  };
}

export async function buildInvoiceSadaqahFactTx(
  tx: Tx,
  invoiceId: number,
): Promise<{
  fact: InvoiceSadaqahFact;
  invoiceNumber: string;
  invoiceDateMonth: string;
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
    })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  if (!inv) return null;

  let workOrderDelivered = true;
  if (inv.sourceType === "WORKORDER") {
    const [wo] = await tx
      .select({ status: workOrders.status })
      .from(workOrders)
      .where(eq(workOrders.invoiceId, invoiceId))
      .limit(1);
    if (wo) {
      workOrderDelivered = wo.status === "DELIVERED";
    } else if (inv.status === "CANCELLED" || inv.status === "RETURNED") {
      workOrderDelivered = false;
    }
  }

  const consignments = await tx
    .select({
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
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
    invoiceDateMonth: toDateStr(inv.invoiceDate).slice(0, 7),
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

  const activeRule = await readActiveSadaqahRuleTx(
    tx,
    existing ? Number(existing.branchId) : null,
  );
  if (!existing && !activeRule) {
    return;
  }

  const built = await buildInvoiceSadaqahFactTx(tx, invoiceId);
  if (!built) return;

  const nowDate = options?.effectiveDate ?? new Date();
  const candidateMonth = options?.effectiveDate
    ? toDateStr(nowDate).slice(0, 7)
    : built.invoiceDateMonth >= SADAQAH_EFFECTIVE_START_MONTH
      ? built.invoiceDateMonth
      : toDateStr(nowDate).slice(0, 7);

  // لا تُحتسب الصدقة بأثر رجعي لأي فاتورة يسبق شهرها تاريخ بدء المنظومة الرسمي (2026-11)
  if (!existing && candidateMonth < SADAQAH_EFFECTIVE_START_MONTH) {
    return;
  }

  const effectiveRule =
    activeRule ??
    (await readActiveSadaqahRuleTx(tx, built.fact.branchId));
  if (!existing && !effectiveRule) {
    return;
  }

  // فحص هل دُفعت صدقة هذه الفاتورة فعلاً ضمن مسيّر شهري مصروف (DISBURSED)؟
  let settledDisbursedRun: { id: number; month: string } | null = null;
  if (existing?.settledInRunId != null) {
    const [run] = await tx
      .select({
        id: sadaqahMonthlyRuns.id,
        month: sadaqahMonthlyRuns.month,
        status: sadaqahMonthlyRuns.status,
      })
      .from(sadaqahMonthlyRuns)
      .where(eq(sadaqahMonthlyRuns.id, Number(existing.settledInRunId)))
      .limit(1);
    if (run && run.status === "DISBURSED") {
      settledDisbursedRun = { id: Number(run.id), month: run.month };
    }
  }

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
  // 1) الفواتير المرتبطة بمسيّر DISBURSED لا تتأثر إطلاقاً بتعديل/إيقاف القاعدة لاحقاً؛
  //    فقط عودة الفاتورة أو انخفاض ربحها الفعلي يولّد استرداداً مرحّلاً (Carryover).
  // 2) الفواتير المقيّمة سابقاً في شهر مفتوح تحتفظ بتقييمها الأصلي ما لم تتغير الفاتورة نفسها
  //    أو يطلب المالك صراحةً إعادة التقييم (`forceCurrentRule: true`) مع قاعدة مفعلة.
  if (existing) {
    const sameFinancials =
      netSaleNowD.eq(money(existing.netSaleAmount)) &&
      profitNowD.eq(money(existing.realizedProfit));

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
    } else if (settledDisbursedRun) {
      if (sameFinancials || profitNowD.gte(money(existing.realizedProfit))) {
        return;
      }
      // مرتجع جزئي بعد صرف المسيّر: خفض التخصيص بنسبة انخفاض الربح الفعلي فقط دون تأثر بتغير القاعدة
      const prevProfitD = money(existing.realizedProfit);
      const scaledAlloc =
        prevProfitD.gt(0) && prevAllocD.gt(0)
          ? Decimal.min(
              prevAllocD,
              round2(prevAllocD.times(profitNowD).div(prevProfitD)),
            )
          : money(0);
      const belowMin =
        effectiveRule != null &&
        netSaleNowD.lte(money(effectiveRule.minInvoiceAmount));
      const finalScaled = belowMin ? money(0) : scaledAlloc;
      evaluation = {
        eligible: finalScaled.gt(0),
        status: finalScaled.gt(0) ? "ELIGIBLE_ACCRUED" : "BELOW_THRESHOLD",
        allocatedAmount: toDbMoney(finalScaled),
        companyRetainedProfit: toDbMoney(round2(profitNowD.minus(finalScaled))),
        sadaqahShareOfProfitPct: profitNowD.gt(0)
          ? toDbMoney(round2(finalScaled.times(100).div(profitNowD)))
          : "0.00",
        companyShareOfProfitPct: profitNowD.gt(0)
          ? toDbMoney(
              round2(
                new Decimal(100).minus(finalScaled.times(100).div(profitNowD)),
              ),
            )
          : "100.00",
        reasonAr: "تعديل نسبي لاستحقاق الفاتورة بعد مرتجع جزئي تالٍ للصرف.",
      };
    } else if (!effectiveRule) {
      // إيقاف القاعدة يوقف الفواتير الجديدة فقط ولا يمسح الصندوق المتجمع للفواتير المكتملة السليمة
      if (sameFinancials || profitNowD.gte(money(existing.realizedProfit))) {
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
        companyRetainedProfit: toDbMoney(round2(profitNowD.minus(scaledAlloc))),
        sadaqahShareOfProfitPct: "0.00",
        companyShareOfProfitPct: "100.00",
        reasonAr: "تخفيض استحقاق الصدقة تبعاً لمرتجع جزئي أثناء إيقاف القاعدة.",
      };
    } else if (!options?.forceCurrentRule) {
      if (sameFinancials) {
        return;
      }
      // إذا كانت الفاتورة محمية مسبقاً بصفر وانخفض ربحها بمرتجع جزئي، تظل محمية بصفر دون أثر رجعي لقاعدة جديدة
      if (
        existing.status !== "ELIGIBLE_ACCRUED" &&
        profitNowD.lte(money(existing.realizedProfit))
      ) {
        return;
      }
    }
  }

  const newAllocD = money(evaluation.allocatedAmount);
  const deltaD = round2(newAllocD.minus(prevAllocD));

  const currentOperationalMonth = candidateMonth;

  // إذا كان الشهر الأصلي قد صُرف مسيّره فعلاً، لا نرفع التخصيص التاريخي للفاتورة بعد الصرف،
  // ولكن إذا انخفض أو سقط التخصيص بسبب مرتجع/إلغاء نسجّل Carryover سالب للشهر القادم!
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

  // تحديد شهر الاستحقاق: إذا كان التخصيص يحمل رصيداً سابقاً يبقى في شهره، وإلا شهر القيد الحالي
  const accrualMonth =
    existing && prevAllocD.gt(0)
      ? existing.accrualMonth
      : currentOperationalMonth;

  if (!existing) {
    const res = await tx.insert(sadaqahInvoiceAllocations).values({
      invoiceId,
      branchId: built.fact.branchId,
      ruleId: effectiveRule?.id ?? null,
      ruleVersion: effectiveRule?.version ?? null,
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
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({
        ruleId: effectiveRule?.id ?? existing.ruleId,
        ruleVersion: effectiveRule?.version ?? existing.ruleVersion,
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

  const activeRule = await readActiveSadaqahRuleTx(tx, branchId ?? null);

  // نجمع الفواتير المسجلة في هذا الشهر + كافة فواتير الشهر التامة غير المقيدة بعد (بما فيها فواتير شهر 2026-11 كاملة منذ بداية الشهر)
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

  if (activeRule) {
    const monthInvoices = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          gte(
            sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
            start,
          ),
          lt(
            sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
            endExclusive,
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
