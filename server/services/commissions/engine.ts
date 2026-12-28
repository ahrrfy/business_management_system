/* ============================================================================
 * محرّك احتساب تشغيلة العمولات الشهرية (S3) — القلب المالي للوحدة.
 *
 * الخوارزمية (قرارات المالك ٦/٧/٢٦ + تصميم السلامة المالية):
 *  ١) حارس التسلسل: لا احتساب لشهر P وثمة تشغيلة أقدم ما تزال مسودة — سلسلة الترحيل
 *     السالب تُبنى على المعتمَد فقط، والقفز يفسدها.
 *  ٢) رأس التشغيلة تحت FOR UPDATE: معتمدة ⇒ CONFLICT؛ مسودة ⇒ إعادة احتساب (حذف الأسطر
 *     وإعادة إدراجها — uq_cline_run_emp يضمن سطراً واحداً لكل موظف)؛ غائبة ⇒ إدراج
 *     (uq_commission_period يحسم أي سباق إنشاء مزدوج بـER_DUP_ENTRY).
 *  ٣) الأهلية: إسناد خطة يغطّي P (effectiveFrom ≤ P ≤ effectiveTo|∞) لموظف مرتبط بمستخدم.
 *     employmentStatus لا يُفلتَر عمداً — المفصول منتصف الشهر يستحق ما باعه (§التسوية).
 *  ٤) الوعاء من كنسة base.ts (إسناد ذكي + مرتجعات الشهر تتبع البائع الأصلي).
 *  ٥) الترحيل: carryIn = carryOut آخر سطر **معتمد** بفترة أقدم؛ grossBase = مبيعات −
 *     مرتجعات + carryIn؛ effectiveBase = max(0, grossBase)؛ carryOut = min(0, grossBase).
 *  ٦) الشريحة: آخر عتبة ≤ المقياس (TARGET_PCT: نسبة الإنجاز٪؛ AMOUNT_SLAB: الأساس الفعلي)،
 *     والنسبة على **كامل** الأساس + مكافأة مقطوعة. لا هدف على TARGET_PCT ⇒ سطر صفري
 *     (يُكتب دائماً — يحفظ سلسلة الترحيل ويُبقي الموظف مرئياً في مراجعة الصرف).
 *  ٧) لقطات كاملة في السطر (الهدف/الخطة/الشريحة/النِّسَب) — تعديل الخطط لاحقاً لا يمسّ
 *     تشغيلة معتمدة، والمسودة تلتقط الجديد عند إعادة الاحتساب.
 *
 * كل الحساب decimal.js (money/round2/toDbMoney) — ممنوع Number على الأموال (§٥).
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, asc, eq, gt, inArray, isNotNull, lt, sql } from "drizzle-orm";
import {
  commissionAssignments,
  commissionPlans,
  commissionPlanTiers,
  commissionRunLines,
  commissionRuns,
  employees,
  salesTargets,
  shifts,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, round2, toDbMoney } from "../money";
import { withTx, type Actor } from "../tx";
import {
  computeEligiblePerInvoiceShares,
  computeNetSalesByUser,
  type UserMonthBase,
} from "./base";
import {
  computeHistoricalReturnClawbacksTx,
  type EligibleWithClawbackFlag,
} from "./clawbackPosting";
import { assertPeriod, periodDateRange } from "./period";
import {
  PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER,
  UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER,
  type PlanBasis,
} from "./plans";
import { DIGITAL_COMMISSION_POLICY } from "./digitalReconciliation";

export interface EligibleRow {
  employeeId: number;
  userId: number;
  branchId: number | null;
  planId: number;
}

export interface PlanWithTiers {
  id: number;
  name: string;
  basis: PlanBasis;
  tierMode: "TARGET_PCT" | "AMOUNT_SLAB";
  perInvoiceFixedAmount: Decimal;
  perInvoiceMinNetAmount: Decimal;
  bountyPerWorkOrder: Decimal;
  bountyPerOnlineOrder: Decimal;
  cashierBalancingAllowance: Decimal;
  cashierDisqualificationThreshold: Decimal;
  tiers: {
    sort: number;
    threshold: Decimal;
    ratePct: Decimal;
    fixedBonus: Decimal;
  }[];
}

export interface CarryInSnapshot {
  carryOut: Decimal;
  planBasis: PlanBasis;
}

/** الإسنادات الفعّالة للشهر P — سطر لكل موظف مؤهَّل (التداخل ممنوع كتابةً؛ نحسم دفاعياً بالأحدث).
 *  مشتركة مع لوحة الإنجاز/«أدائي» الحيّتين (S5) ⇒ تقبل DB أو Tx. */
export async function loadEligible(
  runner: DB | Tx,
  period: string,
  scopedBranchId: number | null = null,
): Promise<EligibleRow[]> {
  const rows = await runner
    .select({
      employeeId: commissionAssignments.employeeId,
      planId: commissionAssignments.planId,
      effectiveFrom: commissionAssignments.effectiveFrom,
      userId: employees.userId,
      branchId: employees.branchId,
    })
    .from(commissionAssignments)
    .innerJoin(employees, eq(employees.id, commissionAssignments.employeeId))
    .innerJoin(
      commissionPlans,
      eq(commissionPlans.id, commissionAssignments.planId),
    )
    .where(
      and(
        sql`${commissionAssignments.effectiveFrom} <= ${period}`,
        sql`(${commissionAssignments.effectiveTo} IS NULL OR ${commissionAssignments.effectiveTo} >= ${period})`,
        sql`${employees.userId} IS NOT NULL`,
        scopedBranchId == null
          ? undefined
          : eq(employees.branchId, scopedBranchId),
      ),
    )
    .orderBy(
      asc(commissionAssignments.effectiveFrom),
      asc(commissionAssignments.id),
    );

  const byEmployee = new Map<number, EligibleRow>();
  for (const r of rows) {
    byEmployee.set(Number(r.employeeId), {
      employeeId: Number(r.employeeId),
      userId: Number(r.userId),
      branchId: r.branchId != null ? Number(r.branchId) : null,
      planId: Number(r.planId),
    });
  }
  return Array.from(byEmployee.values());
}

export async function loadPlans(
  runner: DB | Tx,
  planIds: number[],
): Promise<Map<number, PlanWithTiers>> {
  if (planIds.length === 0) return new Map();
  const plans = await runner
    .select()
    .from(commissionPlans)
    .where(inArray(commissionPlans.id, planIds));
  const tiers = await runner
    .select()
    .from(commissionPlanTiers)
    .where(inArray(commissionPlanTiers.planId, planIds))
    .orderBy(
      asc(commissionPlanTiers.planId),
      asc(commissionPlanTiers.threshold),
    );

  const map = new Map<number, PlanWithTiers>();
  for (const p of plans) {
    if (p.basis !== "NET_SALES" && p.basis !== "COLLECTED" && p.basis !== "PROFIT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `الخطة «${p.name}» بأساس غير معروف (${p.basis}).`,
      });
    }
    map.set(Number(p.id), {
      id: Number(p.id),
      name: p.name,
      basis: p.basis,
      tierMode: p.tierMode,
      perInvoiceFixedAmount: money(p.perInvoiceFixedAmount ?? "0"),
      perInvoiceMinNetAmount: money(p.perInvoiceMinNetAmount ?? "0"),
      bountyPerWorkOrder: money(p.bountyPerWorkOrder ?? "0"),
      bountyPerOnlineOrder: money(p.bountyPerOnlineOrder ?? "0"),
      cashierBalancingAllowance: money(p.cashierBalancingAllowance ?? "0"),
      cashierDisqualificationThreshold: money(p.cashierDisqualificationThreshold ?? "5000"),
      tiers: [],
    });
  }
  for (const t of tiers) {
    map.get(Number(t.planId))?.tiers.push({
      sort: t.sort,
      threshold: money(t.threshold),
      ratePct: money(t.ratePct),
      fixedBonus: money(t.fixedBonus),
    });
  }
  return map;
}

/** carryOut آخر سطر معتمد بفترة أقدم من P لكل موظف مع أساسه (لمنع خلط الترحيل بين أسس متباينة). */
export async function loadCarryInWithBasis(
  runner: DB | Tx,
  period: string,
  targetEmployeeId?: number,
): Promise<Map<number, CarryInSnapshot>> {
  const rows = await runner
    .select({
      employeeId: commissionRunLines.employeeId,
      carryOut: commissionRunLines.carryOut,
      detail: commissionRunLines.detail,
      period: commissionRuns.period,
    })
    .from(commissionRunLines)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
    .where(
      and(
        eq(commissionRuns.status, "approved"),
        lt(commissionRuns.period, period),
        targetEmployeeId != null ? eq(commissionRunLines.employeeId, targetEmployeeId) : undefined,
      ),
    );

  const latest = new Map<number, { period: string; carryOut: Decimal; planBasis: PlanBasis }>();
  for (const r of rows) {
    const empId = Number(r.employeeId);
    const prev = latest.get(empId);
    const rawBasis = (r.detail as { planBasis?: unknown } | null)?.planBasis;
    const planBasis: PlanBasis =
      rawBasis === "COLLECTED" || rawBasis === "PROFIT" ? rawBasis : "NET_SALES";
    if (!prev || r.period > prev.period) {
      latest.set(empId, { period: r.period, carryOut: money(r.carryOut), planBasis });
    }
  }
  const out = new Map<number, CarryInSnapshot>();
  latest.forEach((v, empId) => out.set(empId, { carryOut: v.carryOut, planBasis: v.planBasis }));
  return out;
}

/** carryOut آخر سطر معتمد بفترة أقدم من P لكل موظف — التوافق الرجعي مع المستدعين القدامى. */
export async function loadCarryIn(
  runner: DB | Tx,
  period: string,
  targetEmployeeId?: number,
): Promise<Map<number, Decimal>> {
  const snapshots = await loadCarryInWithBasis(runner, period, targetEmployeeId);
  const out = new Map<number, Decimal>();
  snapshots.forEach((v, empId) => out.set(empId, v.carryOut));
  return out;
}

/** الدالة النقية الموحّدة لاحتساب وعاء وعمولة موظف واحد — مصدر الحقيقة المشترك بين engine.ts وperformance.ts. */
export function evaluateEmployeeCommission(opts: {
  plan: PlanWithTiers;
  base: UserMonthBase | undefined;
  carrySnapshot: CarryInSnapshot | undefined;
  target: Decimal | null;
  clawedReturnBase?: Decimal;
  clawedBadDebtBase?: Decimal;
  historicalClawback?: Decimal;
  clawbackOnly?: boolean;
  overrideBountyPerWorkOrder?: Decimal;
  overrideBountyPerOnlineOrder?: Decimal;
  overrideCashierAllowance?: Decimal;
  overrideCashierThreshold?: Decimal;
  userShifts?: { actualCashCounted: Decimal; expectedCash: Decimal }[];
}) {
  const { plan, base, clawbackOnly = false } = opts;
  const sales = base?.sales ?? new Decimal(0);
  const returns = base?.returns ?? new Decimal(0);
  const netConsigDeduction = Decimal.max(0, round2(base?.consigDeduction ?? new Decimal(0)));
  const consigReturnReversal = base?.consigReturnReversal ?? new Decimal(0);
  const badDebtWriteOffs = base?.badDebtWriteOffs ?? new Decimal(0);
  const collectedAmount = base?.collectedAmount ?? new Decimal(0);
  const collectedRefunds = base?.collectedRefunds ?? new Decimal(0);
  const ownedCogs = base?.ownedCogs ?? new Decimal(0);

  // منع خلط الترحيل السالب بين أسس متباينة (NET_SALES vs COLLECTED vs PROFIT)
  const carryIn =
    opts.carrySnapshot && opts.carrySnapshot.planBasis === plan.basis
      ? opts.carrySnapshot.carryOut
      : new Decimal(0);
  const clawedReturnBase = opts.clawedReturnBase ?? new Decimal(0);
  const clawedBadDebtBase = opts.clawedBadDebtBase ?? new Decimal(0);
  const historicalClawback = opts.historicalClawback ?? new Decimal(0);
  const unclawedReturns = Decimal.max(0, round2(returns.minus(clawedReturnBase)));
  const unclawedCollectedRefunds = Decimal.max(
    0,
    round2(collectedRefunds.minus(clawedReturnBase)),
  );
  const unclawedBadDebt = Decimal.max(0, round2(badDebtWriteOffs.minus(clawedBadDebtBase)));

  let basisDisplaySales = sales;
  let basisDisplayReturns = returns;
  let grossBase = new Decimal(0);
  if (!clawbackOnly) {
    if (plan.basis === "COLLECTED") {
      basisDisplaySales = collectedAmount;
      basisDisplayReturns = collectedRefunds;
      grossBase = round2(
        collectedAmount.minus(unclawedCollectedRefunds).plus(carryIn),
      );
    } else if (plan.basis === "PROFIT") {
      grossBase = round2(
        sales
          .minus(unclawedReturns)
          .minus(netConsigDeduction)
          .minus(ownedCogs)
          .minus(unclawedBadDebt)
          .plus(carryIn),
      );
    } else {
      grossBase = round2(
        sales
          .minus(unclawedReturns)
          .minus(netConsigDeduction)
          .minus(unclawedBadDebt)
          .plus(carryIn),
      );
    }
  }
  const effectiveBase = clawbackOnly ? new Decimal(0) : Decimal.max(0, grossBase);
  const carryOut = clawbackOnly ? carryIn : Decimal.min(0, grossBase);
  const target = clawbackOnly ? null : opts.target;
  const achievementPct =
    !clawbackOnly && target && target.gt(0)
      ? round2(effectiveBase.div(target).times(100))
      : null;

  const { tier, ratePct, fixedBonus, commission: tierCommission } = clawbackOnly
    ? { tier: null, ratePct: new Decimal(0), fixedBonus: new Decimal(0), commission: new Decimal(0) }
    : applyPlanTier(plan, effectiveBase, achievementPct);

  const effWoBountyRate =
    opts.overrideBountyPerWorkOrder && opts.overrideBountyPerWorkOrder.gt(0)
      ? opts.overrideBountyPerWorkOrder
      : plan.bountyPerWorkOrder;
  const effOnlineBountyRate =
    opts.overrideBountyPerOnlineOrder && opts.overrideBountyPerOnlineOrder.gt(0)
      ? opts.overrideBountyPerOnlineOrder
      : plan.bountyPerOnlineOrder;
  const effCashierAllowance =
    opts.overrideCashierAllowance && opts.overrideCashierAllowance.gt(0)
      ? opts.overrideCashierAllowance
      : plan.cashierBalancingAllowance;
  const effCashierThreshold =
    opts.overrideCashierThreshold ?? plan.cashierDisqualificationThreshold;

  const perInvoiceStats =
    clawbackOnly || plan.perInvoiceFixedAmount.lte(0)
      ? { eligibleShareCount: new Decimal(0), eligibleInvoiceCount: 0 }
      : computeEligiblePerInvoiceShares({
          invoiceShares: base?.invoiceShares ?? [],
          minNetAmount: plan.perInvoiceMinNetAmount,
          hasWorkOrderBounty: effWoBountyRate.gt(0),
          hasOnlineOrderBounty: effOnlineBountyRate.gt(0),
        });
  const perInvoiceCommission = clawbackOnly
    ? new Decimal(0)
    : round2(perInvoiceStats.eligibleShareCount.times(plan.perInvoiceFixedAmount));

  const activityBounties = clawbackOnly
    ? { workOrderBounty: new Decimal(0), fulfillerBounty: new Decimal(0), totalBounties: new Decimal(0) }
    : calculateActivityBounties({
        completedWorkOrdersCount: base?.workOrderCount ?? 0,
        bountyPerWorkOrder: effWoBountyRate,
        dispatchedOnlineOrdersCount: base?.fulfilledOrderCount ?? 0,
        bountyPerOnlineOrder: effOnlineBountyRate,
      });

  const cashierBonus =
    clawbackOnly || effCashierAllowance.lte(0)
      ? { eligible: false, bonusAmount: new Decimal(0), reason: null as string | null, disqualificationReason: null as string | null }
      : evaluateCashierBalancingBonus({
          shifts: opts.userShifts ?? [],
          balancingAllowance: effCashierAllowance,
          disqualificationThreshold: effCashierThreshold,
        });

  const totalLineCommission = round2(
    tierCommission
      .plus(perInvoiceCommission)
      .plus(activityBounties.totalBounties)
      .plus(cashierBonus.eligible ? cashierBonus.bonusAmount : new Decimal(0))
      .minus(historicalClawback),
  );

  return {
    basisDisplaySales,
    basisDisplayReturns,
    sales,
    returns,
    netConsigDeduction,
    consigReturnReversal,
    badDebtWriteOffs,
    ownedCogs,
    collectedAmount,
    collectedRefunds,
    carryIn,
    grossBase,
    effectiveBase,
    carryOut,
    target,
    achievementPct,
    tier,
    ratePct,
    fixedBonus,
    tierCommission,
    eligibleInvoiceShareCount: perInvoiceStats.eligibleShareCount,
    eligibleInvoiceCount: perInvoiceStats.eligibleInvoiceCount,
    perInvoiceCommission,
    activityBounties,
    cashierBonus,
    historicalClawback,
    clawedReturnBase,
    splitSuspectCount: base?.splitSuspectCount ?? 0,
    totalLineCommission,
  };
}

/** تطبيق شريحة الخطة على الأساس الفعلي — دالة نقية مشتركة بين المحرّك (اللقطات) والعرض الحيّ (S5).
 *  القاعدة: آخر عتبة ≤ المقياس (TARGET_PCT: نسبة الإنجاز؛ AMOUNT_SLAB: الأساس)، والنسبة على كامل الأساس. */
export function applyPlanTier(
  plan: Pick<PlanWithTiers, "tierMode" | "tiers">,
  effectiveBase: Decimal,
  achievementPct: Decimal | null,
): {
  tier: PlanWithTiers["tiers"][number] | null;
  ratePct: Decimal;
  fixedBonus: Decimal;
  commission: Decimal;
} {
  const measure =
    plan.tierMode === "TARGET_PCT" ? achievementPct : effectiveBase;
  let tier: PlanWithTiers["tiers"][number] | null = null;
  const sortedTiers = [...plan.tiers].sort((a, b) =>
    a.threshold.comparedTo(b.threshold),
  );
  if (measure != null) {
    for (const t of sortedTiers) if (t.threshold.lte(measure)) tier = t;
  }
  const ratePct = tier ? tier.ratePct : new Decimal(0);
  const fixedBonus = tier ? tier.fixedBonus : new Decimal(0);
  const commission = tier
    ? round2(effectiveBase.times(ratePct).div(100)).plus(fixedBonus)
    : new Decimal(0);
  return { tier, ratePct, fixedBonus, commission };
}

/**
 * حساب الشرائح التصاعدية الهامشية (Marginal Progressive Slabs — Tax-bracket style):
 * تُطبَّق الشرائح تدريجياً فقط على المبيعات الواقعة ضمن كل شريحة لتفادي قفزات العتبات الحادة.
 */
export function calculateMarginalSlabs(
  effectiveBase: Decimal,
  slabs: { from: Decimal; to?: Decimal; ratePct: Decimal }[],
): Decimal {
  let totalCommission = new Decimal(0);
  for (const slab of slabs) {
    if (effectiveBase.lte(slab.from)) continue;
    const bracketUpper = slab.to
      ? Decimal.min(effectiveBase, slab.to)
      : effectiveBase;
    const taxableInBracket = bracketUpper.minus(slab.from);
    if (taxableInBracket.gt(0)) {
      const comm = round2(taxableInBracket.times(slab.ratePct).div(100));
      totalCommission = totalCommission.plus(comm);
    }
  }
  return totalCommission;
}

/**
 * احتساب حوافز ومكافآت الأنشطة لموظفي الاستقبال ومجهزي الطلبات:
 * حافز مقطوع لكل أمر شغل منجز / طلب متجر مجهز (COORDINATION_STORE_ORDERS.md).
 */
export function calculateActivityBounties(opts: {
  completedWorkOrdersCount: number;
  bountyPerWorkOrder: Decimal;
  dispatchedOnlineOrdersCount: number;
  bountyPerOnlineOrder: Decimal;
}): {
  workOrderBounty: Decimal;
  fulfillerBounty: Decimal;
  totalBounties: Decimal;
} {
  const woCount = Math.max(0, opts.completedWorkOrdersCount);
  const foCount = Math.max(0, opts.dispatchedOnlineOrdersCount);
  const woBounty = round2(new Decimal(woCount).times(opts.bountyPerWorkOrder));
  const foBounty = round2(
    new Decimal(foCount).times(opts.bountyPerOnlineOrder),
  );
  return {
    workOrderBounty: woBounty,
    fulfillerBounty: foBounty,
    totalBounties: woBounty.plus(foBounty),
  };
}

/**
 * تقييم حافز دقة إقفال الدرج النقدي للكاشير (Cashier Balancing Bonus):
 * يُمنح فقط في حال مطابقة الصندوق وانعدام العجز فوق سقف التسامح عبر كافة الورديات.
 */
export function evaluateCashierBalancingBonus(opts: {
  shifts: { actualCashCounted: Decimal; expectedCash: Decimal }[];
  balancingAllowance: Decimal;
  disqualificationThreshold: Decimal;
}): {
  eligible: boolean;
  bonusAmount: Decimal;
  disqualificationReason?: string;
  reason?: string;
} {
  if (!opts.shifts || opts.shifts.length === 0) {
    return {
      eligible: false,
      bonusAmount: new Decimal(0),
      reason: "no_shifts_recorded",
      disqualificationReason: "no_shifts_recorded",
    };
  }

  let hasViolation = false;
  let maxShortage = new Decimal(0);

  for (const sh of opts.shifts) {
    const variance = sh.actualCashCounted.minus(sh.expectedCash);
    if (variance.lt(0)) {
      const shortage = variance.abs();
      if (shortage.gt(maxShortage)) maxShortage = shortage;
      if (shortage.gt(opts.disqualificationThreshold)) {
        hasViolation = true;
      }
    }
  }

  if (hasViolation) {
    const reasonMsg = `تجاوز العجز النقدي سقف التسامح (${maxShortage.toString()} د.ع)`;
    return {
      eligible: false,
      bonusAmount: new Decimal(0),
      disqualificationReason: reasonMsg,
      reason: reasonMsg,
    };
  }

  return {
    eligible: true,
    bonusAmount: opts.balancingAllowance,
  };
}

/**
 * مضاعف تحقيق الهدف (Target Multiplier / Accelerator):
 * مسرّع إضافي عند تجاوز نسبة تحقيق الهدف للحدود القياسية (100% و120%).
 */
export function calculateTargetMultiplier(
  achievementPct: Decimal | null,
  tiers: { thresholdPct: Decimal; multiplier: Decimal }[] = [
    { thresholdPct: new Decimal("120"), multiplier: new Decimal("1.50") },
    { thresholdPct: new Decimal("100"), multiplier: new Decimal("1.20") },
    { thresholdPct: new Decimal("0"), multiplier: new Decimal("1.00") },
  ],
): Decimal {
  if (!achievementPct || achievementPct.lt(0)) return new Decimal("1.00");
  const sorted = [...tiers].sort((a, b) =>
    b.thresholdPct.gt(a.thresholdPct) ? 1 : -1,
  );
  for (const t of sorted) {
    if (achievementPct.gte(t.thresholdPct)) {
      return t.multiplier;
    }
  }
  return new Decimal("1.00");
}

export interface ComputeCommissionRunOptions {
  bountyPerWorkOrder?: Decimal | string | number;
  bountyPerOnlineOrder?: Decimal | string | number;
  cashierBalancingAllowance?: Decimal | string | number;
  cashierDisqualificationThreshold?: Decimal | string | number;
  cashierShiftsByUser?:
    | Map<number, { actualCashCounted: Decimal; expectedCash: Decimal }[]>
    | Record<number, { actualCashCounted: Decimal; expectedCash: Decimal }[]>;
}

export interface ComputeResult {
  runId: number;
  period: string;
  employeeCount: number;
  totalCommission: string;
  recomputed: boolean;
}

/** احتساب (أو إعادة احتساب مسودة) تشغيلة عمولات الشهر P — ذرّي بالكامل. */
export async function computeCommissionRun(
  period: string,
  actor: Actor,
  scopedBranchId: number | null = null,
  options?: ComputeCommissionRunOptions,
): Promise<ComputeResult> {
  const p = assertPeriod(period);
  return withTx(async (tx) => {
    // ١) حارس التسلسل — الترحيل يُقرأ من المعتمَد فقط، فلا نقفز فوق مسودة أقدم.
    const [olderDraft] = await tx
      .select({ id: commissionRuns.id, period: commissionRuns.period })
      .from(commissionRuns)
      .where(
        and(eq(commissionRuns.status, "draft"), lt(commissionRuns.period, p)),
      )
      .limit(1);
    if (olderDraft) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `اعتمد (أو احذف) تشغيلة شهر ${olderDraft.period} أولاً — الترحيل السالب يُبنى على المعتمَد.`,
      });
    }
    const [laterApproved] = await tx
      .select({ id: commissionRuns.id, period: commissionRuns.period })
      .from(commissionRuns)
      .where(
        and(eq(commissionRuns.status, "approved"), gt(commissionRuns.period, p)),
      )
      .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
      .limit(1);
    if (laterApproved) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن احتساب تشغيلة عمولات لشهر يسبق تشغيلة معتمدة لاحقة",
          why: `توجد تشغيلة عمولات معتمدة لشهر لاحق (${laterApproved.period}) بُني ترحيلها السالب على الأشهر السابقة`,
          doThis: `أعد فتح تشغيلة شهر ${laterApproved.period} أولاً قبل احتساب شهر ${p}`,
        }),
      });
    }

    // ٢) رأس التشغيلة ومسودّات الأشهر اللاحقة تحت قفل تصاعدي (period, id) مطابق لـ updatePlan.
    const [existing] = await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.period, p))
      .for("update");
    const downstreamDrafts = await tx
      .select({
        id: commissionRuns.id,
        period: commissionRuns.period,
        notes: commissionRuns.notes,
      })
      .from(commissionRuns)
      .where(
        and(eq(commissionRuns.status, "draft"), gt(commissionRuns.period, p)),
      )
      .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
      .for("update");
    let runId: number;
    let recomputed = false;
    if (existing) {
      if (existing.status === "approved") {
        throw new TRPCError({
          code: "CONFLICT",
          message: `تشغيلة عمولات ${p} معتمدة — لا يُعاد احتسابها. ألغِ الاعتماد أولاً إن لزم.`,
        });
      }
      runId = Number(existing.id);
      recomputed = true;
      await tx
        .delete(commissionRunLines)
        .where(
          and(
            eq(commissionRunLines.runId, runId),
            scopedBranchId == null
              ? undefined
              : eq(commissionRunLines.branchId, scopedBranchId),
          ),
        );
    } else {
      const res = await tx
        .insert(commissionRuns)
        .values({ period: p, status: "draft", createdBy: actor.userId });
      runId = extractInsertId(res);
    }

    // ٣) الأهلية والمدخلات (شاملاً البائعين ذوي مرتجعات فواتير أشهر سابقة معتمدة C-05 حتى لو انتهى إسنادهم أو كانت مبيعاتهم صفرية).
    const activeEligible: EligibleWithClawbackFlag[] = await loadEligible(
      tx,
      p,
      scopedBranchId,
    );
    const activeEligibleIds = new Set(
      activeEligible.map((e) => e.employeeId),
    );
    const initialPlans = await loadPlans(
      tx,
      Array.from(new Set(activeEligible.map((e) => e.planId))),
    );
    const { extraEligible, clawbackByEmployee } =
      await computeHistoricalReturnClawbacksTx(
        tx,
        p,
        scopedBranchId,
        activeEligibleIds,
        initialPlans,
      );
    const eligible: EligibleWithClawbackFlag[] = [
      ...activeEligible,
      ...extraEligible,
    ];
    if (eligible.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا موظفين بإسناد خطة فعّال لهذا الشهر — أسند الخطط أولاً من «خطط العمولات».",
      });
    }
    const missingExtraPlanIds = Array.from(
      new Set(extraEligible.map((e) => e.planId)),
    ).filter((pid) => !initialPlans.has(pid));
    const extraPlans =
      missingExtraPlanIds.length > 0
        ? await loadPlans(tx, missingExtraPlanIds)
        : new Map<number, PlanWithTiers>();
    const plans = new Map<number, PlanWithTiers>([
      ...Array.from(initialPlans.entries()),
      ...Array.from(extraPlans.entries()),
    ]);
    const baseByUser = await computeNetSalesByUser(tx, p);
    const carryByEmployee = await loadCarryInWithBasis(tx, p);
    const targetRows = await tx
      .select({
        employeeId: salesTargets.employeeId,
        targetAmount: salesTargets.targetAmount,
      })
      .from(salesTargets)
      .where(eq(salesTargets.period, p));
    const targetByEmployee = new Map(
      targetRows.map((t) => [Number(t.employeeId), money(t.targetAmount)]),
    );

    // إعداد معطيات الحوافز ومكافأة موازنة الدرج (تُقرأ من الخطة أو من خيارات التشغيل)
    const overrideBountyPerWorkOrder =
      options?.bountyPerWorkOrder != null
        ? money(options.bountyPerWorkOrder)
        : undefined;
    const overrideBountyPerOnlineOrder =
      options?.bountyPerOnlineOrder != null
        ? money(options.bountyPerOnlineOrder)
        : undefined;
    const overrideCashierAllowance =
      options?.cashierBalancingAllowance != null
        ? money(options.cashierBalancingAllowance)
        : undefined;
    const overrideCashierThreshold =
      options?.cashierDisqualificationThreshold != null
        ? money(options.cashierDisqualificationThreshold)
        : undefined;
    const anyPlanNeedsCashierShifts =
      (overrideCashierAllowance?.gt(0) ?? false) ||
      Array.from(plans.values()).some((pl) => pl.cashierBalancingAllowance.gt(0));

    const cashierShiftsMap = new Map<
      number,
      { actualCashCounted: Decimal; expectedCash: Decimal }[]
    >();
    if (options?.cashierShiftsByUser) {
      if (options.cashierShiftsByUser instanceof Map) {
        options.cashierShiftsByUser.forEach((v, k) =>
          cashierShiftsMap.set(k, v),
        );
      } else {
        for (const [k, v] of Object.entries(options.cashierShiftsByUser)) {
          cashierShiftsMap.set(Number(k), v);
        }
      }
    } else if (anyPlanNeedsCashierShifts) {
      const { from, toExclusive } = periodDateRange(p);
      const dbShifts = await tx
        .select({
          userId: shifts.userId,
          countedCash: shifts.countedCash,
          expectedCash: shifts.expectedCash,
        })
        .from(shifts)
        .where(
          and(
            eq(shifts.status, "CLOSED"),
            sql`${shifts.openedAt} >= ${from}`,
            sql`${shifts.openedAt} < ${toExclusive}`,
            isNotNull(shifts.countedCash),
            isNotNull(shifts.expectedCash),
          ),
        );
      for (const sh of dbShifts) {
        const uId = Number(sh.userId);
        if (!cashierShiftsMap.has(uId)) cashierShiftsMap.set(uId, []);
        cashierShiftsMap.get(uId)!.push({
          actualCashCounted: money(sh.countedCash!),
          expectedCash: money(sh.expectedCash!),
        });
      }
    }

    // ٤) سطر لكل موظف مؤهَّل — حتى بصفر نشاط (سلسلة الترحيل + اكتمال الالتقاط).
    let totalSales = new Decimal(0);
    let totalReturns = new Decimal(0);
    let totalCommission = new Decimal(0);

    for (const e of eligible) {
      const plan = plans.get(e.planId);
      if (!plan)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `خطة مفقودة (${e.planId}).`,
        });

      const base = baseByUser.get(e.userId);
      const clawbackInfo = clawbackByEmployee.get(e.employeeId);
      const evalRes = evaluateEmployeeCommission({
        plan,
        base,
        carrySnapshot: carryByEmployee.get(e.employeeId),
        target: targetByEmployee.get(e.employeeId) ?? null,
        clawedReturnBase: clawbackInfo?.clawedReturnBase,
        clawedBadDebtBase: clawbackInfo?.clawedBadDebtBase,
        historicalClawback: clawbackInfo?.clawbackCommission,
        clawbackOnly: e.clawbackOnly,
        overrideBountyPerWorkOrder,
        overrideBountyPerOnlineOrder,
        overrideCashierAllowance,
        overrideCashierThreshold,
        userShifts: cashierShiftsMap.get(e.userId) ?? [],
      });

      await tx.insert(commissionRunLines).values({
        runId,
        employeeId: e.employeeId,
        userId: e.userId,
        branchId: e.branchId,
        baseSales: toDbMoney(evalRes.basisDisplaySales),
        baseReturns: toDbMoney(evalRes.basisDisplayReturns),
        baseConsignDeduction: toDbMoney(evalRes.netConsigDeduction),
        carryIn: toDbMoney(evalRes.carryIn),
        effectiveBase: toDbMoney(evalRes.effectiveBase),
        carryOut: toDbMoney(evalRes.carryOut),
        targetAmount: evalRes.target ? toDbMoney(evalRes.target) : null,
        achievementPct: evalRes.achievementPct ? evalRes.achievementPct.toFixed(2) : null,
        planId: plan.id,
        tierIndex: evalRes.tier ? evalRes.tier.sort : null,
        ratePct: evalRes.ratePct.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
        fixedBonus: toDbMoney(evalRes.fixedBonus),
        commissionAmount: toDbMoney(evalRes.totalLineCommission),
        detail: {
          computedByUserId: actor.userId,
          digitalExclusionPolicy: DIGITAL_COMMISSION_POLICY,
          planName: plan.name,
          planBasis: plan.basis,
          tierMode: plan.tierMode,
          planTiers: plan.tiers.map((t) => ({
            sort: t.sort,
            threshold: toDbMoney(t.threshold),
            ratePct: t.ratePct.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
            fixedBonus: toDbMoney(t.fixedBonus),
          })),
          perInvoiceFixedAmount: toDbMoney(plan.perInvoiceFixedAmount),
          perInvoiceMinNetAmount: toDbMoney(plan.perInvoiceMinNetAmount),
          eligibleInvoiceShareCount: evalRes.eligibleInvoiceShareCount.toFixed(4),
          eligibleInvoiceCount: evalRes.eligibleInvoiceCount,
          perInvoiceCommission: toDbMoney(evalRes.perInvoiceCommission),
          consigReturnReversal: toDbMoney(evalRes.consigReturnReversal),
          badDebtWriteOffs: toDbMoney(evalRes.badDebtWriteOffs),
          ownedCogs: toDbMoney(evalRes.ownedCogs),
          splitSuspectCount: evalRes.splitSuspectCount,
          clawbackOnly: Boolean(e.clawbackOnly),
          tierThreshold: evalRes.tier ? evalRes.tier.threshold.toFixed(2) : null,
          saleEntryCount: base?.saleEntryCount ?? 0,
          returnEntryCount: base?.returnEntryCount ?? 0,
          fulfilledOrderCount: base?.fulfilledOrderCount ?? 0,
          workOrderCount: base?.workOrderCount ?? 0,
          noTarget: !e.clawbackOnly && plan.tierMode === "TARGET_PCT" && !evalRes.target,
          tierCommission: toDbMoney(evalRes.tierCommission),
          ...(clawbackInfo
            ? {
                historicalClawback: toDbMoney(evalRes.historicalClawback),
                clawedReturnBase: toDbMoney(evalRes.clawedReturnBase),
                clawbackBreakdown: clawbackInfo.breakdown,
              }
            : {}),
          activityBounties: {
            workOrderBounty: toDbMoney(evalRes.activityBounties.workOrderBounty),
            fulfillerBounty: toDbMoney(evalRes.activityBounties.fulfillerBounty),
            totalBounties: toDbMoney(evalRes.activityBounties.totalBounties),
          },
          cashierBonus: {
            eligible: evalRes.cashierBonus.eligible,
            bonusAmount: toDbMoney(evalRes.cashierBonus.bonusAmount),
            reason:
              evalRes.cashierBonus.disqualificationReason ??
              evalRes.cashierBonus.reason ??
              null,
          },
        },
      });

      totalSales = totalSales.plus(evalRes.basisDisplaySales);
      totalReturns = totalReturns.plus(evalRes.basisDisplayReturns);
      totalCommission = totalCommission.plus(evalRes.totalLineCommission);
    }

    // ٥) رأس التشغيلة — بعد احتساب فرعٍ واحد تُعاد مجاميع الرأس من جميع الأسطر القائمة؛
    // مدير الفرع لا يحذف/يعيد احتساب أسطر الفروع الأخرى، والسلطة المركزية (scope=null)
    // تعيد بناء الكشف كاملاً. المُحتسِب الأخير يبقى maker المحظور من الاعتماد.
    const [runTotals] = await tx
      .select({
        employeeCount: sql<number>`COUNT(*)`,
        totalBaseSales: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseSales}), 0) AS CHAR)`,
        totalBaseReturns: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseReturns}), 0) AS CHAR)`,
        totalCommission: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.commissionAmount}), 0) AS CHAR)`,
      })
      .from(commissionRunLines)
      .where(eq(commissionRunLines.runId, runId));
    const cleanedNotes = existing?.notes
      ? existing.notes
          .split(/\s*\|\s*/)
          .filter(
            (part) =>
              part.trim() &&
              !(
                scopedBranchId == null &&
                (part.includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER) ||
                  part.includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER))
              ),
          )
          .join(" | ") || null
      : existing?.notes ?? null;
    await tx
      .update(commissionRuns)
      .set({
        employeeCount: Number(runTotals?.employeeCount ?? 0),
        totalBaseSales: toDbMoney(runTotals?.totalBaseSales ?? "0"),
        totalBaseReturns: toDbMoney(runTotals?.totalBaseReturns ?? "0"),
        totalCommission: toDbMoney(runTotals?.totalCommission ?? "0"),
        ...(existing ? { notes: cleanedNotes } : {}),
        version: sql`${commissionRuns.version} + 1`,
        createdBy:
          scopedBranchId != null && existing?.createdBy != null
            ? existing.createdBy
            : actor.userId,
        computedAt: new Date(),
      })
      .where(eq(commissionRuns.id, runId));

    for (const draftDownstream of downstreamDrafts) {
      const curNotes = String(draftDownstream.notes ?? "").trim();
      if (!curNotes.includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER)) {
        const nextNotes = curNotes
          ? `${curNotes} | ${UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER}`
          : UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER;
        await tx
          .update(commissionRuns)
          .set({ notes: nextNotes })
          .where(eq(commissionRuns.id, Number(draftDownstream.id)));
      }
    }

    return {
      runId,
      period: p,
      employeeCount: eligible.length,
      totalCommission: toDbMoney(totalCommission),
      recomputed,
    };
  });
}
