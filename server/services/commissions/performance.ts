/* ============================================================================
 * الأداء الحيّ (S5): لوحة الإنجاز الشهرية + «أدائي» الذاتي.
 *
 * حساب حيّ **قراءةً بحتة** يعيد استعمال محرّك التشغيلات نفسه (كنسة base.ts +
 * loadEligible/loadPlans/loadCarryIn/applyPlanTier) ⇒ رقم اللوحة اليوم = رقم
 * التشغيلة عند احتسابها بنفس اللحظة — مصدر حقيقة واحد بلا انحراف.
 * العمولة المعروضة «تقديرية» حتى تُحتسب التشغيلة وتُعتمد (الصرف من اللقطات فقط).
 *
 * «أدائي» ذاتي بحت: الهوية من users.id في السياق حصراً (لا مدخل employeeId إطلاقاً)
 * — اتّساق مع عزل scopedOwnerId. لا يكشف cost/profit (الأساس مبيعات) ولا أي زميل.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { fullEmployeeName } from "@shared/hr";
import {
  branches,
  commissionAssignments,
  commissionPlans,
  commissionPlanTiers,
  commissionRunLines,
  commissionRuns,
  digitalSaleDetails,
  employees,
  invoiceItems,
  invoices,
  onlineOrders,
  payrollObligations,
  payrollRuns,
  products,
  productVariants,
  salesTargets,
  shifts,
  users,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { baghdadToday } from "../businessDay";
import { money, round2, toDbMoney } from "../money";
import { requireDb } from "../tx";
import { computeNetSalesByUser } from "./base";
import { computeHistoricalReturnClawbacksTx } from "./clawbackPosting";
import { getStandaloneDisbursedLinesMap } from "./disbursement";
import {
  applyPlanTier,
  evaluateEmployeeCommission,
  loadCarryIn,
  loadCarryInWithBasis,
  loadEligible,
  loadPlans,
} from "./engine";
import { assertPeriod, periodDateRange } from "./period";
import type { PlanBasis } from "./plans";

function currentPeriodBaghdad(): string {
  return baghdadToday().slice(0, 7);
}

async function loadClosedCashierShiftsByUser(
  runner: DB | Tx,
  period: string,
  targetUserId?: number,
): Promise<Map<number, { actualCashCounted: Decimal; expectedCash: Decimal }[]>> {
  const { from, toExclusive } = periodDateRange(period);
  const dbShifts = await runner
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
        targetUserId != null ? eq(shifts.userId, targetUserId) : undefined,
      ),
    );
  const map = new Map<number, { actualCashCounted: Decimal; expectedCash: Decimal }[]>();
  for (const sh of dbShifts) {
    const uId = Number(sh.userId);
    const list = map.get(uId) ?? [];
    list.push({
      actualCashCounted: money(sh.countedCash!),
      expectedCash: money(sh.expectedCash!),
    });
    map.set(uId, list);
  }
  return map;
}

export type CommissionPayoutState =
  | "draft"
  | "approved_pending"
  | "payroll_captured"
  | "payroll_paid"
  | "standalone_paid";

function derivePayoutState(opts: {
  runStatus: "draft" | "approved";
  payrollRunId: number | null;
  payrollStatus: string | null;
  employeePayrollPaid?: boolean | null;
  hasStandaloneReceipt: boolean;
}): CommissionPayoutState {
  if (opts.runStatus !== "approved") return "draft";
  if (opts.hasStandaloneReceipt) return "standalone_paid";
  if (opts.payrollRunId != null) {
    const isPaid =
      opts.employeePayrollPaid != null
        ? opts.employeePayrollPaid
        : opts.payrollStatus === "paid";
    return isPaid ? "payroll_paid" : "payroll_captured";
  }
  return "approved_pending";
}

/**
 * اشتقاق حالة صرف الراتب لكل موظف على حدة من التزامات صافي الراتب (`payrollObligations`)
 * حتى لا تُصنَّف عمولة موظفٍ صُرف راتبه جزئياً عبر `payroll.pay(itemIds)` كمعلّقة لحين صرف بقية الموظفين.
 */
async function loadEmployeePayrollPaidMap(
  db: DB | Tx,
  employeeId: number,
  rows: Array<{ payrollRunId: number | null; payrollRevisionNo: number | null }>,
): Promise<Map<number, boolean>> {
  const revByRunId = new Map<number, number>();
  for (const r of rows) {
    if (r.payrollRunId != null) {
      revByRunId.set(Number(r.payrollRunId), Number(r.payrollRevisionNo ?? 0));
    }
  }
  const runIds = Array.from(revByRunId.keys());
  const paidByRunId = new Map<number, boolean>();
  if (runIds.length === 0) return paidByRunId;

  const obligations = await db
    .select({
      runId: payrollObligations.runId,
      revisionNo: payrollObligations.revisionNo,
      status: payrollObligations.status,
      remainingAmount: payrollObligations.remainingAmount,
    })
    .from(payrollObligations)
    .where(
      and(
        inArray(payrollObligations.runId, runIds),
        eq(payrollObligations.employeeId, employeeId),
        eq(payrollObligations.kind, "SALARY_NET"),
        ne(payrollObligations.status, "REVERSED"),
      ),
    );

  for (const ob of obligations) {
    if (ob.runId == null) continue;
    const rid = Number(ob.runId);
    const expectedRev = revByRunId.get(rid);
    if (expectedRev != null && Number(ob.revisionNo ?? 0) !== expectedRev) continue;
    const settled = ob.status === "SETTLED" || money(ob.remainingAmount).lte(0);
    // إذا وُجد أكثر من سجل غير معكوس لنفس (المسيّر، الموظف)، يُعدّ مدفوعاً فقط إن سُدّد الكل.
    const prev = paidByRunId.get(rid);
    paidByRunId.set(rid, prev == null ? settled : prev && settled);
  }
  return paidByRunId;
}

export interface LeaderboardRow {
  rank: number;
  employeeId: number;
  employeeName: string;
  position: string | null;
  photoUrl: string | null;
  branchId: number | null;
  branchName: string | null;
  planName: string;
  planBasis: PlanBasis;
  sales: string;
  returns: string;
  consigDeduction: string;
  badDebtWriteOffs: string;
  carryIn: string;
  effectiveBase: string;
  target: string | null;
  achievementPct: string | null;
  eligibleInvoiceShareCount: string;
  perInvoiceCommission: string;
  activityBountiesTotal: string;
  cashierBonusAmount: string;
  historicalClawback: string;
  splitSuspectCount: number;
  projectedCommission: string;
  reachedTarget: boolean;
}

export interface LeaderboardResult {
  period: string;
  rows: LeaderboardRow[];
  totals: {
    sales: string;
    effectiveBase: string;
    target: string;
    projectedCommission: string;
    withTarget: number;
    reached: number;
    below50: number;
  };
}

/** لوحة الإنجاز الحيّة لشهر P — ترتيب بالقاعدة الفعلية تنازلياً. */
export async function getLeaderboard(
  period: string,
  scopedBranchId: number | null = null,
): Promise<LeaderboardResult> {
  const p = assertPeriod(period);
  const db = requireDb();

  const eligible = await loadEligible(db, p, scopedBranchId);
  if (eligible.length === 0) {
    return {
      period: p,
      rows: [],
      totals: { sales: "0.00", effectiveBase: "0.00", target: "0.00", projectedCommission: "0.00", withTarget: 0, reached: 0, below50: 0 },
    };
  }

  const plans = await loadPlans(db, Array.from(new Set(eligible.map((e) => e.planId))));
  const baseByUser = await computeNetSalesByUser(db, p);
  const carryByEmployee = await loadCarryInWithBasis(db, p);
  const anyPlanNeedsCashierShifts = Array.from(plans.values()).some((pl) =>
    pl.cashierBalancingAllowance.gt(0),
  );
  const [cashierShiftsByUser, clawbackPreview, targetRows] = await Promise.all([
    anyPlanNeedsCashierShifts
      ? loadClosedCashierShiftsByUser(db, p)
      : Promise.resolve(new Map<number, { actualCashCounted: Decimal; expectedCash: Decimal }[]>()),
    computeHistoricalReturnClawbacksTx(
      db,
      p,
      scopedBranchId,
      new Set(eligible.map((e) => e.employeeId)),
      plans,
    ),
    db
      .select({ employeeId: salesTargets.employeeId, targetAmount: salesTargets.targetAmount })
      .from(salesTargets)
      .where(eq(salesTargets.period, p)),
  ]);
  const targetByEmployee = new Map(targetRows.map((t) => [Number(t.employeeId), money(t.targetAmount)]));

  const empRows = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      photoUrl: employees.photoUrl,
      branchName: branches.name,
    })
    .from(employees)
    .leftJoin(branches, eq(branches.id, employees.branchId))
    .where(inArray(employees.id, eligible.map((e) => e.employeeId)));
  const empById = new Map(empRows.map((r) => [Number(r.id), r]));

  let tSales = new Decimal(0);
  let tBase = new Decimal(0);
  let tTarget = new Decimal(0);
  let tProjected = new Decimal(0);
  let withTarget = 0;
  let reached = 0;
  let below50 = 0;

  const unranked = eligible.map((e) => {
    const plan = plans.get(e.planId)!;
    const base = baseByUser.get(e.userId);
    const clawbackInfo = clawbackPreview.clawbackByEmployee.get(e.employeeId);
    const evalRes = evaluateEmployeeCommission({
      plan,
      base,
      carrySnapshot: carryByEmployee.get(e.employeeId),
      target: targetByEmployee.get(e.employeeId) ?? null,
      clawedReturnBase: clawbackInfo?.clawedReturnBase,
      clawedBadDebtBase: clawbackInfo?.clawedBadDebtBase,
      historicalClawback: clawbackInfo?.clawbackCommission,
      userShifts: cashierShiftsByUser.get(e.userId) ?? [],
    });

    tSales = tSales.plus(evalRes.basisDisplaySales);
    tBase = tBase.plus(evalRes.effectiveBase);
    tProjected = tProjected.plus(evalRes.totalLineCommission);
    if (evalRes.target && evalRes.target.gt(0)) {
      withTarget++;
      tTarget = tTarget.plus(evalRes.target);
      if (evalRes.achievementPct!.gte(100)) reached++;
      else if (evalRes.achievementPct!.lt(50)) below50++;
    }

    const emp = empById.get(e.employeeId);
    return {
      employeeId: e.employeeId,
      employeeName: emp ? fullEmployeeName(emp) : `#${e.employeeId}`,
      position: emp?.position ?? null,
      photoUrl: emp?.photoUrl ?? null,
      branchId: e.branchId,
      branchName: emp?.branchName ?? null,
      planName: plan.name,
      planBasis: plan.basis,
      _base: evalRes.effectiveBase,
      sales: toDbMoney(evalRes.basisDisplaySales),
      returns: toDbMoney(evalRes.basisDisplayReturns),
      consigDeduction: toDbMoney(evalRes.netConsigDeduction),
      badDebtWriteOffs: toDbMoney(evalRes.badDebtWriteOffs),
      carryIn: toDbMoney(evalRes.carryIn),
      effectiveBase: toDbMoney(evalRes.effectiveBase),
      target: evalRes.target ? toDbMoney(evalRes.target) : null,
      achievementPct: evalRes.achievementPct ? evalRes.achievementPct.toFixed(2) : null,
      eligibleInvoiceShareCount: evalRes.eligibleInvoiceShareCount.toFixed(2),
      perInvoiceCommission: toDbMoney(evalRes.perInvoiceCommission),
      activityBountiesTotal: toDbMoney(evalRes.activityBounties.totalBounties),
      cashierBonusAmount: toDbMoney(evalRes.cashierBonus.eligible ? evalRes.cashierBonus.bonusAmount : new Decimal(0)),
      historicalClawback: toDbMoney(evalRes.historicalClawback),
      splitSuspectCount: evalRes.splitSuspectCount,
      projectedCommission: toDbMoney(evalRes.totalLineCommission),
      reachedTarget: evalRes.achievementPct != null && evalRes.achievementPct.gte(100),
    };
  });

  unranked.sort((a, b) => b._base.comparedTo(a._base));
  const rows: LeaderboardRow[] = unranked.map((r, i) => {
    const { _base, ...rest } = r;
    void _base;
    return { rank: i + 1, ...rest };
  });

  return {
    period: p,
    rows,
    totals: {
      sales: toDbMoney(tSales),
      effectiveBase: toDbMoney(tBase),
      target: toDbMoney(tTarget),
      projectedCommission: toDbMoney(tProjected),
      withTarget,
      reached,
      below50,
    },
  };
}

export interface MyHistoryRow {
  runId: number;
  lineId: number;
  period: string;
  effectiveBase: string;
  commissionAmount: string;
  status: "draft" | "approved";
  payoutState: CommissionPayoutState;
  payrollRunId: number | null;
  standaloneVoucherNumber: string | null;
  standalonePaidAt: string | null;
  baseSales: string;
  baseReturns: string;
  baseConsignDeduction: string;
  carryIn: string;
  carryOut: string;
  targetAmount: string | null;
  achievementPct: string | null;
  planName: string;
  planBasis: PlanBasis;
  tierMode: "TARGET_PCT" | "AMOUNT_SLAB";
  tierApplied: boolean;
  tierThreshold: string | null;
  ratePct: string;
  fixedBonus: string;
  perInvoiceCommission: string;
  activityBounties: { workOrderBounty: string; fulfillerBounty: string; totalBounties: string };
  cashierBonus: { eligible: boolean; bonusAmount: string; reason: string | null };
  historicalClawback: string;
  badDebtWriteOffs: string;
  computedAt: string | null;
}

export interface MyStatusResult {
  period: string;
  employeeName: string;
  position: string | null;
  branchName: string | null;
  photoUrl?: string | null;
  planName: string | null;
  planBasis: PlanBasis | null;
  tierMode: "TARGET_PCT" | "AMOUNT_SLAB" | null;
  sales: string;
  returns: string;
  /** حصص بضاعة الأمانة المستثناة من الوعاء (0 إن لا شيء) — القرار ٤: العمولة على الهامش فقط. */
  consignDeduction: string;
  badDebtWriteOffs: string;
  carryIn: string;
  effectiveBase: string;
  carryOut: string;
  target: string | null;
  achievementPct: string | null;
  tierApplied: boolean;
  tierThreshold: string | null;
  ratePct: string;
  fixedBonus: string;
  perInvoiceCommission: string;
  activityBounties: { workOrderBounty: string; fulfillerBounty: string; totalBounties: string };
  cashierBonus: { eligible: boolean; bonusAmount: string; reason: string | null };
  historicalClawback: string;
  /** تقديري من الأرقام الحيّة — الصرف الفعلي من تشغيلة معتمدة فقط. */
  projectedCommission: string;
  /** سطر التشغيلة الفعلي لهذا الشهر إن احتُسب (مسودة/معتمدة) — محافظ على الشكل الدقيق للتوافق الرجعي. */
  settled: { commissionAmount: string; status: "draft" | "approved" } | null;
  /** تفصيل حالة صرف سطر الشهر الجاري للعرض والطباعة. */
  settledDetail: MyHistoryRow | null;
  /** آخر ٣ أشهر سابقة من التشغيلات (الأحدث أولاً). */
  history: MyHistoryRow[];
}

function parseLineDetailSummary(
  rawDetail: unknown,
  fallbackPlanName: string | null,
  fallbackPlanBasis: PlanBasis | null,
) {
  const d =
    rawDetail && typeof rawDetail === "object"
      ? (rawDetail as {
          planName?: string;
          planBasis?: PlanBasis;
          tierMode?: "TARGET_PCT" | "AMOUNT_SLAB";
          tierThreshold?: string | null;
          perInvoiceCommission?: string;
          activityBounties?: {
            workOrderBounty?: string;
            fulfillerBounty?: string;
            totalBounties?: string;
          };
          cashierBonus?: {
            eligible?: boolean;
            bonusAmount?: string;
            reason?: string | null;
          };
          historicalClawback?: string;
          badDebtWriteOffs?: string;
        })
      : {};
  return {
    planName: fallbackPlanName ?? d.planName ?? "—",
    planBasis:
      d.planBasis === "COLLECTED" || d.planBasis === "PROFIT" || d.planBasis === "NET_SALES"
        ? d.planBasis
        : (fallbackPlanBasis ?? "NET_SALES"),
    tierMode: (d.tierMode === "AMOUNT_SLAB" ? "AMOUNT_SLAB" : "TARGET_PCT") as
      | "TARGET_PCT"
      | "AMOUNT_SLAB",
    tierThreshold: d.tierThreshold ?? null,
    perInvoiceCommission: toDbMoney(d.perInvoiceCommission ?? "0"),
    activityBounties: {
      workOrderBounty: toDbMoney(d.activityBounties?.workOrderBounty ?? "0"),
      fulfillerBounty: toDbMoney(d.activityBounties?.fulfillerBounty ?? "0"),
      totalBounties: toDbMoney(d.activityBounties?.totalBounties ?? "0"),
    },
    cashierBonus: {
      eligible: Boolean(d.cashierBonus?.eligible),
      bonusAmount: toDbMoney(d.cashierBonus?.bonusAmount ?? "0"),
      reason: d.cashierBonus?.reason ?? null,
    },
    historicalClawback: toDbMoney(d.historicalClawback ?? "0"),
    badDebtWriteOffs: toDbMoney(d.badDebtWriteOffs ?? "0"),
  };
}

/** «أدائي» — الهوية من userId حصراً؛ null = لا موظف مرتبط أو لا خطة/هدف/استرداد/سطر له. */
export async function getMyStatus(userId: number, period?: string): Promise<MyStatusResult | null> {
  const p = period ? assertPeriod(period) : currentPeriodBaghdad();
  const db = requireDb();

  const [emp] = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      photoUrl: employees.photoUrl,
      branchId: employees.branchId,
      branchName: branches.name,
    })
    .from(employees)
    .leftJoin(branches, eq(branches.id, employees.branchId))
    .where(eq(employees.userId, userId))
    .limit(1);
  if (!emp) return null;
  const employeeId = Number(emp.id);

  const [eligible, targetRowArr, lineRows] = await Promise.all([
    loadEligible(db, p),
    db
      .select({ targetAmount: salesTargets.targetAmount })
      .from(salesTargets)
      .where(and(eq(salesTargets.employeeId, employeeId), eq(salesTargets.period, p)))
      .limit(1),
    db
      .select({
        runId: commissionRuns.id,
        lineId: commissionRunLines.id,
        period: commissionRuns.period,
        status: commissionRuns.status,
        computedAt: commissionRuns.computedAt,
        payrollRunId: commissionRuns.payrollRunId,
        payrollStatus: payrollRuns.status,
        payrollRevisionNo: payrollRuns.revisionNo,
        baseSales: commissionRunLines.baseSales,
        baseReturns: commissionRunLines.baseReturns,
        baseConsignDeduction: commissionRunLines.baseConsignDeduction,
        carryIn: commissionRunLines.carryIn,
        effectiveBase: commissionRunLines.effectiveBase,
        carryOut: commissionRunLines.carryOut,
        targetAmount: commissionRunLines.targetAmount,
        achievementPct: commissionRunLines.achievementPct,
        tierIndex: commissionRunLines.tierIndex,
        ratePct: commissionRunLines.ratePct,
        fixedBonus: commissionRunLines.fixedBonus,
        commissionAmount: commissionRunLines.commissionAmount,
        detail: commissionRunLines.detail,
        planName: commissionPlans.name,
        planBasis: commissionPlans.basis,
      })
      .from(commissionRunLines)
      .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
      .leftJoin(commissionPlans, eq(commissionPlans.id, commissionRunLines.planId))
      .leftJoin(payrollRuns, eq(payrollRuns.id, commissionRuns.payrollRunId))
      .where(eq(commissionRunLines.employeeId, employeeId))
      .orderBy(desc(commissionRuns.period))
      .limit(6),
  ]);

  const mine = eligible.find((e) => e.employeeId === employeeId) ?? null;
  const targetRow = targetRowArr[0] ?? null;
  const target = targetRow ? money(targetRow.targetAmount) : null;
  const settledRowRaw = lineRows.find((l) => l.period === p) ?? null;

  const myPlans = mine ? await loadPlans(db, [mine.planId]) : new Map();
  const clawbackRes = await computeHistoricalReturnClawbacksTx(
    db,
    p,
    null,
    mine ? new Set([employeeId]) : new Set<number>(),
    myPlans,
  );
  const myClawback = clawbackRes.clawbackByEmployee.get(employeeId) ?? null;
  const hasHistoricalClawback =
    myClawback != null && myClawback.clawbackCommission.gt(0);

  if (!mine && !target && !hasHistoricalClawback && !settledRowRaw) {
    return null; // لا خطة ولا هدف ولا استرداد عكسي ولا تشغيلة لهذا الشهر — تختفي البطاقة.
  }

  const baseByUser = await computeNetSalesByUser(db, p, undefined, userId);
  const base = baseByUser.get(userId);
  const carrySnapshot = (await loadCarryInWithBasis(db, p, employeeId)).get(employeeId);

  let planName: string | null = null;
  let planBasis: PlanBasis | null = null;
  let tierMode: MyStatusResult["tierMode"] = null;
  let sales = base?.sales ?? new Decimal(0);
  let returns = base?.returns ?? new Decimal(0);
  // base.consigDeduction مطروح منه consigReturnReversal مسبقاً داخل base.ts — لا نكرّر الطرح!
  let consigDeduction = Decimal.max(0, round2(base?.consigDeduction ?? new Decimal(0)));
  let badDebtWriteOffs = base?.badDebtWriteOffs ?? new Decimal(0);
  let carryIn = carrySnapshot?.carryOut ?? new Decimal(0);
  const unclawedReturns = Decimal.max(
    0,
    round2(returns.minus(myClawback?.clawedReturnBase ?? new Decimal(0))),
  );
  const unclawedBadDebt = Decimal.max(
    0,
    round2(badDebtWriteOffs.minus(myClawback?.clawedBadDebtBase ?? new Decimal(0))),
  );
  const rawGross = sales
    .minus(unclawedReturns)
    .minus(consigDeduction)
    .minus(unclawedBadDebt)
    .plus(carryIn);
  let effectiveBase = Decimal.max(0, round2(rawGross));
  let carryOut = Decimal.min(0, round2(rawGross));
  let achievementPct = target && target.gt(0) ? round2(effectiveBase.div(target).times(100)) : null;
  let tierApplied = false;
  let tierThreshold: string | null = null;
  let ratePct = new Decimal(0);
  let fixedBonus = new Decimal(0);
  let perInvoiceCommission = new Decimal(0);
  let activityBounties = {
    workOrderBounty: new Decimal(0),
    fulfillerBounty: new Decimal(0),
    totalBounties: new Decimal(0),
  };
  let cashierBonus = {
    eligible: false,
    bonusAmount: new Decimal(0),
    reason: null as string | null,
  };
  let historicalClawback = myClawback?.clawbackCommission ?? new Decimal(0);
  let projected = round2(historicalClawback.neg());

  if (mine) {
    const plan = myPlans.get(mine.planId)!;
    const userShifts = plan.cashierBalancingAllowance.gt(0)
      ? (await loadClosedCashierShiftsByUser(db, p, userId)).get(userId) ?? []
      : [];
    const evalRes = evaluateEmployeeCommission({
      plan,
      base,
      carrySnapshot,
      target,
      clawedReturnBase: myClawback?.clawedReturnBase,
      clawedBadDebtBase: myClawback?.clawedBadDebtBase,
      historicalClawback: myClawback?.clawbackCommission,
      userShifts,
    });
    planName = plan.name;
    planBasis = plan.basis;
    tierMode = plan.tierMode;
    sales = evalRes.basisDisplaySales;
    returns = evalRes.basisDisplayReturns;
    consigDeduction = evalRes.netConsigDeduction;
    badDebtWriteOffs = evalRes.badDebtWriteOffs;
    carryIn = evalRes.carryIn;
    effectiveBase = evalRes.effectiveBase;
    carryOut = evalRes.carryOut;
    achievementPct = evalRes.achievementPct;
    tierApplied = evalRes.tier != null;
    tierThreshold = evalRes.tier ? toDbMoney(evalRes.tier.threshold) : null;
    ratePct = evalRes.ratePct;
    fixedBonus = evalRes.fixedBonus;
    perInvoiceCommission = evalRes.perInvoiceCommission;
    activityBounties = evalRes.activityBounties;
    cashierBonus = {
      eligible: evalRes.cashierBonus.eligible,
      bonusAmount: evalRes.cashierBonus.eligible
        ? evalRes.cashierBonus.bonusAmount
        : new Decimal(0),
      reason:
        evalRes.cashierBonus.disqualificationReason ??
        evalRes.cashierBonus.reason ??
        null,
    };
    historicalClawback = evalRes.historicalClawback;
    projected = evalRes.totalLineCommission;
  }

  // قراءة سندات الصرف المستقل للتشغيلات المعتمدة غير المرتبطة بمسيّر رواتب
  const standaloneMapsByRun = new Map<
    number,
    Awaited<ReturnType<typeof getStandaloneDisbursedLinesMap>>
  >();
  for (const lr of lineRows) {
    if (lr.status === "approved" && lr.payrollRunId == null && !standaloneMapsByRun.has(Number(lr.runId))) {
      standaloneMapsByRun.set(
        Number(lr.runId),
        await getStandaloneDisbursedLinesMap(db, Number(lr.runId)),
      );
    }
  }

  const employeePayrollPaidByRunId = await loadEmployeePayrollPaidMap(
    db,
    employeeId,
    lineRows.map((l) => ({
      payrollRunId: l.payrollRunId != null ? Number(l.payrollRunId) : null,
      payrollRevisionNo:
        l.payrollRevisionNo != null ? Number(l.payrollRevisionNo) : null,
    })),
  );

  const toHistoryRow = (l: (typeof lineRows)[number]): MyHistoryRow => {
    const receipt = standaloneMapsByRun.get(Number(l.runId))?.get(Number(l.lineId)) ?? null;
    const parsed = parseLineDetailSummary(l.detail, l.planName, l.planBasis ?? null);
    const prId = l.payrollRunId != null ? Number(l.payrollRunId) : null;
    return {
      runId: Number(l.runId),
      lineId: Number(l.lineId),
      period: l.period,
      effectiveBase: l.effectiveBase,
      commissionAmount: l.commissionAmount,
      status: l.status,
      payoutState: derivePayoutState({
        runStatus: l.status,
        payrollRunId: prId,
        payrollStatus: l.payrollStatus ?? null,
        employeePayrollPaid:
          prId != null && employeePayrollPaidByRunId.has(prId)
            ? employeePayrollPaidByRunId.get(prId)!
            : null,
        hasStandaloneReceipt: receipt != null,
      }),
      payrollRunId: l.payrollRunId != null ? Number(l.payrollRunId) : null,
      standaloneVoucherNumber: receipt?.voucherNumber ?? null,
      standalonePaidAt: receipt?.paidAt ? receipt.paidAt.toISOString() : null,
      baseSales: l.baseSales,
      baseReturns: l.baseReturns,
      baseConsignDeduction: l.baseConsignDeduction,
      carryIn: l.carryIn,
      carryOut: l.carryOut,
      targetAmount: l.targetAmount ?? null,
      achievementPct: l.achievementPct ?? null,
      planName: parsed.planName,
      planBasis: parsed.planBasis,
      tierMode: parsed.tierMode,
      tierApplied: l.tierIndex != null,
      tierThreshold: parsed.tierThreshold,
      ratePct: l.ratePct,
      fixedBonus: l.fixedBonus,
      perInvoiceCommission: parsed.perInvoiceCommission,
      activityBounties: parsed.activityBounties,
      cashierBonus: parsed.cashierBonus,
      historicalClawback: parsed.historicalClawback,
      badDebtWriteOffs: parsed.badDebtWriteOffs,
      computedAt: l.computedAt ? l.computedAt.toISOString() : null,
    };
  };

  const settledDetail = settledRowRaw ? toHistoryRow(settledRowRaw) : null;
  const history = lineRows
    .filter((l) => l.period < p)
    .slice(0, 3)
    .map(toHistoryRow);

  return {
    period: p,
    employeeName: fullEmployeeName(emp),
    position: emp.position ?? null,
    branchName: emp.branchName ?? null,
    photoUrl: emp.photoUrl ?? null,
    planName,
    planBasis,
    tierMode,
    sales: toDbMoney(sales),
    returns: toDbMoney(returns),
    consignDeduction: toDbMoney(consigDeduction),
    badDebtWriteOffs: toDbMoney(badDebtWriteOffs),
    carryIn: toDbMoney(carryIn),
    effectiveBase: toDbMoney(effectiveBase),
    carryOut: toDbMoney(carryOut),
    target: target ? toDbMoney(target) : null,
    achievementPct: achievementPct ? achievementPct.toFixed(2) : null,
    tierApplied,
    tierThreshold,
    ratePct: ratePct.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    fixedBonus: toDbMoney(fixedBonus),
    perInvoiceCommission: toDbMoney(perInvoiceCommission),
    activityBounties: {
      workOrderBounty: toDbMoney(activityBounties.workOrderBounty),
      fulfillerBounty: toDbMoney(activityBounties.fulfillerBounty),
      totalBounties: toDbMoney(activityBounties.totalBounties),
    },
    cashierBonus: {
      eligible: cashierBonus.eligible,
      bonusAmount: toDbMoney(cashierBonus.bonusAmount),
      reason: cashierBonus.reason,
    },
    historicalClawback: toDbMoney(historicalClawback),
    projectedCommission: toDbMoney(projected),
    settled: settledRowRaw
      ? { commissionAmount: settledRowRaw.commissionAmount, status: settledRowRaw.status }
      : null,
    settledDetail,
    history,
  };
}

/* ============================================================================
 * ملخص عمولات موظف محدد — لبطاقة EmployeeCommissionsCard في ملف الموظف.
 * ========================================================================== */

export interface EmployeeCommissionSummaryResult {
  employeeId: number;
  employeeName: string;
  position: string | null;
  branchId: number | null;
  branchName: string | null;
  hasUserAccount: boolean;
  currentAssignment: {
    id: number;
    planId: number;
    planName: string;
    planBasis: PlanBasis;
    tierMode: "TARGET_PCT" | "AMOUNT_SLAB";
    planIsActive: boolean;
    effectiveFrom: string;
    perInvoiceFixedAmount: string;
    bountyPerWorkOrder: string;
    bountyPerOnlineOrder: string;
    cashierBalancingAllowance: string;
    tiers: { sort: number; threshold: string; ratePct: string; fixedBonus: string }[];
  } | null;
  activePeriod: {
    period: string;
    targetAmount: string | null;
    effectiveBase: string;
    achievementPct: string | null;
    projectedCommission: string;
    perInvoiceCommission: string;
    activityBountiesTotal: string;
    cashierBonusAmount: string;
    historicalClawback: string;
  };
  totals: {
    totalEarned: string;
    totalClawbacks: string;
    totalPaidPayroll: string;
    totalPaidStandalone: string;
    totalPending: string;
  };
  history: (MyHistoryRow & {
    branchName: string | null;
    standaloneReceiptId: number | null;
    standalonePaymentMethod: string | null;
  })[];
}

export async function getEmployeeCommissionSummary(
  employeeId: number,
  scopedBranchId: number | null = null,
): Promise<EmployeeCommissionSummaryResult> {
  const db = requireDb();
  const [emp] = await db
    .select({
      id: employees.id,
      userId: employees.userId,
      branchId: employees.branchId,
      branchName: branches.name,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
    })
    .from(employees)
    .leftJoin(branches, eq(branches.id, employees.branchId))
    .where(eq(employees.id, employeeId))
    .limit(1);

  if (!emp) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر عرض ملخص عمولات الموظف",
        why: `لم يُعثر على سجل موظف بالمعرّف #${employeeId}`,
        doThis: "حدّث الصفحة وتحقق من اختيار موظف قائم في دليل الموظفين",
      }),
    });
  }
  if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرّح بعرض عمولات هذا الموظف",
        why: "الموظف ينتمي إلى فرع آخر خارج نطاق صلاحية فرعك",
        doThis: "اختر موظفاً من فرعك أو اطلب من مسؤول على مستوى الشركة المراجعة",
      }),
    });
  }

  const p = currentPeriodBaghdad();
  const [openAssignRows, targetRows, lineRows] = await Promise.all([
    db
      .select({
        id: commissionAssignments.id,
        planId: commissionAssignments.planId,
        effectiveFrom: commissionAssignments.effectiveFrom,
        planName: commissionPlans.name,
        planBasis: commissionPlans.basis,
        tierMode: commissionPlans.tierMode,
        planIsActive: commissionPlans.isActive,
        perInvoiceFixedAmount: commissionPlans.perInvoiceFixedAmount,
        bountyPerWorkOrder: commissionPlans.bountyPerWorkOrder,
        bountyPerOnlineOrder: commissionPlans.bountyPerOnlineOrder,
        cashierBalancingAllowance: commissionPlans.cashierBalancingAllowance,
      })
      .from(commissionAssignments)
      .innerJoin(commissionPlans, eq(commissionPlans.id, commissionAssignments.planId))
      .where(
        and(
          eq(commissionAssignments.employeeId, employeeId),
          lte(commissionAssignments.effectiveFrom, p),
          or(
            isNull(commissionAssignments.effectiveTo),
            gte(commissionAssignments.effectiveTo, p),
          ),
        ),
      )
      .orderBy(desc(commissionAssignments.effectiveFrom))
      .limit(1),
    db
      .select({ targetAmount: salesTargets.targetAmount })
      .from(salesTargets)
      .where(and(eq(salesTargets.employeeId, employeeId), eq(salesTargets.period, p)))
      .limit(1),
    db
      .select({
        runId: commissionRuns.id,
        lineId: commissionRunLines.id,
        period: commissionRuns.period,
        status: commissionRuns.status,
        computedAt: commissionRuns.computedAt,
        payrollRunId: commissionRuns.payrollRunId,
        payrollStatus: payrollRuns.status,
        payrollRevisionNo: payrollRuns.revisionNo,
        baseSales: commissionRunLines.baseSales,
        baseReturns: commissionRunLines.baseReturns,
        baseConsignDeduction: commissionRunLines.baseConsignDeduction,
        carryIn: commissionRunLines.carryIn,
        effectiveBase: commissionRunLines.effectiveBase,
        carryOut: commissionRunLines.carryOut,
        targetAmount: commissionRunLines.targetAmount,
        achievementPct: commissionRunLines.achievementPct,
        tierIndex: commissionRunLines.tierIndex,
        ratePct: commissionRunLines.ratePct,
        fixedBonus: commissionRunLines.fixedBonus,
        commissionAmount: commissionRunLines.commissionAmount,
        detail: commissionRunLines.detail,
        planName: commissionPlans.name,
        planBasis: commissionPlans.basis,
        lineBranchName: branches.name,
      })
      .from(commissionRunLines)
      .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
      .leftJoin(commissionPlans, eq(commissionPlans.id, commissionRunLines.planId))
      .leftJoin(payrollRuns, eq(payrollRuns.id, commissionRuns.payrollRunId))
      .leftJoin(branches, eq(branches.id, commissionRunLines.branchId))
      .where(eq(commissionRunLines.employeeId, employeeId))
      .orderBy(desc(commissionRuns.period), desc(commissionRuns.id))
      .limit(60),
  ]);

  const openAssign = openAssignRows[0] ?? null;
  const assignTiers = openAssign
    ? await db
        .select({
          sort: commissionPlanTiers.sort,
          threshold: commissionPlanTiers.threshold,
          ratePct: commissionPlanTiers.ratePct,
          fixedBonus: commissionPlanTiers.fixedBonus,
        })
        .from(commissionPlanTiers)
        .where(eq(commissionPlanTiers.planId, openAssign.planId))
        .orderBy(commissionPlanTiers.sort)
    : [];

  const targetDec = targetRows[0] ? money(targetRows[0].targetAmount) : null;
  let liveEffectiveBase = new Decimal(0);
  let liveAchievementPct: Decimal | null = null;
  let liveProjected = new Decimal(0);
  let livePerInvoice = new Decimal(0);
  let liveBounties = new Decimal(0);
  let liveCashierBonus = new Decimal(0);
  let liveClawback = new Decimal(0);

  if (emp.userId != null) {
    const userId = Number(emp.userId);
    const eligible = await loadEligible(db, p);
    const mine = eligible.find((e) => e.employeeId === employeeId) ?? null;
    const planMap = mine ? await loadPlans(db, [mine.planId]) : new Map();
    const [baseByUser, carryMap, clawbackRes] = await Promise.all([
      computeNetSalesByUser(db, p, undefined, userId),
      loadCarryInWithBasis(db, p, employeeId),
      computeHistoricalReturnClawbacksTx(
        db,
        p,
        null,
        mine ? new Set([employeeId]) : new Set<number>(),
        planMap,
      ),
    ]);
    const base = baseByUser.get(userId);
    const myClawback = clawbackRes.clawbackByEmployee.get(employeeId);
    if (mine) {
      const plan = planMap.get(mine.planId)!;
      const userShifts = plan.cashierBalancingAllowance.gt(0)
        ? (await loadClosedCashierShiftsByUser(db, p, userId)).get(userId) ?? []
        : [];
      const evalRes = evaluateEmployeeCommission({
        plan,
        base,
        carrySnapshot: carryMap.get(employeeId),
        target: targetDec,
        clawedReturnBase: myClawback?.clawedReturnBase,
        clawedBadDebtBase: myClawback?.clawedBadDebtBase,
        historicalClawback: myClawback?.clawbackCommission,
        userShifts,
      });
      liveEffectiveBase = evalRes.effectiveBase;
      liveAchievementPct = evalRes.achievementPct;
      liveProjected = evalRes.totalLineCommission;
      livePerInvoice = evalRes.perInvoiceCommission;
      liveBounties = evalRes.activityBounties.totalBounties;
      liveCashierBonus = evalRes.cashierBonus.eligible
        ? evalRes.cashierBonus.bonusAmount
        : new Decimal(0);
      liveClawback = evalRes.historicalClawback;
    } else if (base || myClawback) {
      const sales = base?.sales ?? new Decimal(0);
      const returns = base?.returns ?? new Decimal(0);
      const consig = Decimal.max(0, round2(base?.consigDeduction ?? new Decimal(0)));
      const carryIn = carryMap.get(employeeId)?.carryOut ?? new Decimal(0);
      liveEffectiveBase = Decimal.max(
        0,
        round2(sales.minus(returns).minus(consig).plus(carryIn)),
      );
      liveAchievementPct =
        targetDec && targetDec.gt(0)
          ? round2(liveEffectiveBase.div(targetDec).times(100))
          : null;
      liveClawback = myClawback?.clawbackCommission ?? new Decimal(0);
      liveProjected = round2(liveClawback.neg());
    }
  }

  const standaloneMapsByRun = new Map<
    number,
    Awaited<ReturnType<typeof getStandaloneDisbursedLinesMap>>
  >();
  for (const lr of lineRows) {
    if (
      lr.status === "approved" &&
      lr.payrollRunId == null &&
      !standaloneMapsByRun.has(Number(lr.runId))
    ) {
      standaloneMapsByRun.set(
        Number(lr.runId),
        await getStandaloneDisbursedLinesMap(db, Number(lr.runId)),
      );
    }
  }

  const employeePayrollPaidByRunId = await loadEmployeePayrollPaidMap(
    db,
    employeeId,
    lineRows.map((l) => ({
      payrollRunId: l.payrollRunId != null ? Number(l.payrollRunId) : null,
      payrollRevisionNo:
        l.payrollRevisionNo != null ? Number(l.payrollRevisionNo) : null,
    })),
  );

  let totalEarned = new Decimal(0);
  let totalClawbacks = new Decimal(0);
  let totalPaidPayroll = new Decimal(0);
  let totalPaidStandalone = new Decimal(0);
  let totalPending = new Decimal(0);

  const history = lineRows.map((l) => {
    const receipt = standaloneMapsByRun.get(Number(l.runId))?.get(Number(l.lineId)) ?? null;
    const parsed = parseLineDetailSummary(l.detail, l.planName, l.planBasis ?? null);
    const prId = l.payrollRunId != null ? Number(l.payrollRunId) : null;
    const payoutState = derivePayoutState({
      runStatus: l.status,
      payrollRunId: prId,
      payrollStatus: l.payrollStatus ?? null,
      employeePayrollPaid:
        prId != null && employeePayrollPaidByRunId.has(prId)
          ? employeePayrollPaidByRunId.get(prId)!
          : null,
      hasStandaloneReceipt: receipt != null,
    });
    const commDec = money(l.commissionAmount);
    const clawDec = money(parsed.historicalClawback);
    if (l.status === "approved") {
      if (commDec.gt(0)) totalEarned = totalEarned.plus(commDec);
      totalClawbacks = totalClawbacks.plus(clawDec);
      if (payoutState === "standalone_paid" && commDec.gt(0)) {
        totalPaidStandalone = totalPaidStandalone.plus(commDec);
      } else if (payoutState === "payroll_paid" && commDec.gt(0)) {
        totalPaidPayroll = totalPaidPayroll.plus(commDec);
      } else if (
        (payoutState === "approved_pending" || payoutState === "payroll_captured") &&
        commDec.gt(0)
      ) {
        totalPending = totalPending.plus(commDec);
      }
    } else if (commDec.gt(0)) {
      totalPending = totalPending.plus(commDec);
    }

    return {
      runId: Number(l.runId),
      lineId: Number(l.lineId),
      period: l.period,
      effectiveBase: l.effectiveBase,
      commissionAmount: l.commissionAmount,
      status: l.status,
      payoutState,
      payrollRunId: l.payrollRunId != null ? Number(l.payrollRunId) : null,
      standaloneReceiptId: receipt?.receiptId ?? null,
      standaloneVoucherNumber: receipt?.voucherNumber ?? null,
      standalonePaymentMethod: receipt?.paymentMethod ?? null,
      standalonePaidAt: receipt?.paidAt ? receipt.paidAt.toISOString() : null,
      branchName: l.lineBranchName ?? emp.branchName ?? null,
      baseSales: l.baseSales,
      baseReturns: l.baseReturns,
      baseConsignDeduction: l.baseConsignDeduction,
      carryIn: l.carryIn,
      carryOut: l.carryOut,
      targetAmount: l.targetAmount ?? null,
      achievementPct: l.achievementPct ?? null,
      planName: parsed.planName,
      planBasis: parsed.planBasis,
      tierMode: parsed.tierMode,
      tierApplied: l.tierIndex != null,
      tierThreshold: parsed.tierThreshold,
      ratePct: l.ratePct,
      fixedBonus: l.fixedBonus,
      perInvoiceCommission: parsed.perInvoiceCommission,
      activityBounties: parsed.activityBounties,
      cashierBonus: parsed.cashierBonus,
      historicalClawback: parsed.historicalClawback,
      badDebtWriteOffs: parsed.badDebtWriteOffs,
      computedAt: l.computedAt ? l.computedAt.toISOString() : null,
    };
  });

  return {
    employeeId,
    employeeName: fullEmployeeName(emp),
    position: emp.position ?? null,
    branchId: emp.branchId != null ? Number(emp.branchId) : null,
    branchName: emp.branchName ?? null,
    hasUserAccount: emp.userId != null,
    currentAssignment: openAssign
      ? {
          id: Number(openAssign.id),
          planId: Number(openAssign.planId),
          planName: openAssign.planName,
          planBasis: openAssign.planBasis,
          tierMode: openAssign.tierMode,
          planIsActive: Boolean(openAssign.planIsActive),
          effectiveFrom: openAssign.effectiveFrom,
          perInvoiceFixedAmount: toDbMoney(openAssign.perInvoiceFixedAmount ?? "0"),
          bountyPerWorkOrder: toDbMoney(openAssign.bountyPerWorkOrder ?? "0"),
          bountyPerOnlineOrder: toDbMoney(openAssign.bountyPerOnlineOrder ?? "0"),
          cashierBalancingAllowance: toDbMoney(openAssign.cashierBalancingAllowance ?? "0"),
          tiers: assignTiers.map((t) => ({
            sort: t.sort,
            threshold: toDbMoney(t.threshold),
            ratePct: String(t.ratePct),
            fixedBonus: toDbMoney(t.fixedBonus),
          })),
        }
      : null,
    activePeriod: {
      period: p,
      targetAmount: targetDec ? toDbMoney(targetDec) : null,
      effectiveBase: toDbMoney(liveEffectiveBase),
      achievementPct: liveAchievementPct ? liveAchievementPct.toFixed(2) : null,
      projectedCommission: toDbMoney(liveProjected),
      perInvoiceCommission: toDbMoney(livePerInvoice),
      activityBountiesTotal: toDbMoney(liveBounties),
      cashierBonusAmount: toDbMoney(liveCashierBonus),
      historicalClawback: toDbMoney(liveClawback),
    },
    totals: {
      totalEarned: toDbMoney(round2(totalEarned)),
      totalClawbacks: toDbMoney(round2(totalClawbacks)),
      totalPaidPayroll: toDbMoney(round2(totalPaidPayroll)),
      totalPaidStandalone: toDbMoney(round2(totalPaidStandalone)),
      totalPending: toDbMoney(round2(totalPending)),
    },
    history,
  };
}

export interface CelebrationEvent {
  id: string;
  employeeId: number;
  employeeName: string;
  employeePhotoUrl: string | null;
  orderNumber: string;
  dealAmount: string;
  commissionEarned: string;
  celebrationType: "BIG_DEAL" | "TARGET_100";
  timestamp: string;
}

/**
 * استرجاع إشعارات الاحتفال اللحظي بين الزملاء (Live Celebration):
 * صفقات كبرى (>= 500,000 د.ع) أُغلقت حديثاً لإشعال التنافس والتحفيز الإيجابي.
 */
export async function getRecentCelebrations(scopedBranchId: number | null): Promise<CelebrationEvent[]> {
  const db = requireDb();
  const windowStart = new Date(Date.now() - 4 * 60 * 60 * 1000);

  const onlineNetExpr = sql`GREATEST(0, ${onlineOrders.total} - COALESCE(${onlineOrders.shippingCost}, 0))`;
  const onlineConds = [
    gte(onlineOrders.orderDate, windowStart),
    sql`${onlineNetExpr} >= 500000`,
    eq(onlineOrders.status, "DELIVERED"),
  ];
  if (scopedBranchId != null) {
    onlineConds.push(eq(onlineOrders.branchId, scopedBranchId));
  }

  const invoiceDigitalAmountExpr = sql`GREATEST(
    COALESCE((
      SELECT SUM(ii.\`total\`)
      FROM \`invoiceItems\` ii
      LEFT JOIN \`productVariants\` pv ON pv.\`id\` = ii.\`variantId\`
      LEFT JOIN \`products\` pr ON pr.\`id\` = pv.\`productId\`
      WHERE ii.\`invoiceId\` = ${invoices.id}
        AND ii.\`isGift\` = 0
        AND (
          pr.\`productType\` IN ('DIGITAL_CARD', 'DIGITAL')
          OR EXISTS (SELECT 1 FROM \`digitalSaleDetails\` dsd WHERE dsd.\`invoiceItemId\` = ii.\`id\`)
        )
    ), 0),
    COALESCE((
      SELECT SUM(dsd2.\`sellPriceSnapshot\`)
      FROM \`digitalSaleDetails\` dsd2
      WHERE dsd2.\`invoiceId\` = ${invoices.id}
    ), 0)
  )`;
  const invoiceEligibleExpr = sql`GREATEST(0, ${invoices.total} - COALESCE(${invoices.deliveryFee}, 0) - ${invoiceDigitalAmountExpr})`;

  const invoiceConds = [
    gte(invoices.invoiceDate, windowStart),
    sql`${invoiceEligibleExpr} >= 500000`,
    ne(invoices.status, "CANCELLED"),
  ];
  if (scopedBranchId != null) {
    invoiceConds.push(eq(invoices.branchId, scopedBranchId));
  }

  const [bigOrders, bigInvoices] = await Promise.all([
    db
      .select({
        id: onlineOrders.id,
        orderNumber: onlineOrders.orderNumber,
        total: sql<string>`CAST(${onlineNetExpr} AS CHAR)`,
        userId: sql<number | null>`COALESCE(${onlineOrders.preparedByUserId}, ${onlineOrders.claimedByUserId})`,
        occurredAt: onlineOrders.orderDate,
        userName: users.name,
        employeeId: employees.id,
        photoUrl: employees.photoUrl,
      })
      .from(onlineOrders)
      .leftJoin(users, eq(sql`COALESCE(${onlineOrders.preparedByUserId}, ${onlineOrders.claimedByUserId})`, users.id))
      .leftJoin(employees, eq(employees.userId, users.id))
      .where(and(...onlineConds))
      .orderBy(desc(onlineOrders.orderDate))
      .limit(5),
    db
      .select({
        id: invoices.id,
        orderNumber: invoices.invoiceNumber,
        total: sql<string>`CAST(${invoiceEligibleExpr} AS CHAR)`,
        userId: sql<number | null>`COALESCE(${invoices.salesRepId}, ${invoices.createdBy})`,
        occurredAt: invoices.invoiceDate,
        userName: users.name,
        employeeId: employees.id,
        photoUrl: employees.photoUrl,
      })
      .from(invoices)
      .leftJoin(users, eq(sql`COALESCE(${invoices.salesRepId}, ${invoices.createdBy})`, users.id))
      .leftJoin(employees, eq(employees.userId, users.id))
      .where(and(...invoiceConds))
      .orderBy(desc(invoices.invoiceDate))
      .limit(5),
  ]);

  const candidates = [
    ...bigOrders.map((o) => ({
      celebId: `celeb_ord_${o.id}`,
      orderNumber: o.orderNumber,
      dealAmount: money(o.total),
      userId: o.userId != null ? Number(o.userId) : 0,
      employeeId: o.employeeId != null ? Number(o.employeeId) : 0,
      employeeName: o.userName ?? "زميل المبيعات",
      photoUrl: o.photoUrl ?? null,
      occurredAt: o.occurredAt,
    })),
    ...bigInvoices.map((inv) => ({
      celebId: `celeb_inv_${inv.id}`,
      orderNumber: inv.orderNumber,
      dealAmount: money(inv.total),
      userId: inv.userId != null ? Number(inv.userId) : 0,
      employeeId: inv.employeeId != null ? Number(inv.employeeId) : 0,
      employeeName: inv.userName ?? "زميل المبيعات",
      photoUrl: inv.photoUrl ?? null,
      occurredAt: inv.occurredAt,
    })),
  ]
    .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
    .slice(0, 5);

  if (candidates.length === 0) return [];

  const period = currentPeriodBaghdad();
  const eligible = await loadEligible(db, period, scopedBranchId);
  const eligibleByEmp = new Map(eligible.map((e) => [e.employeeId, e]));
  const planIds = Array.from(
    new Set(
      candidates
        .map((c) => eligibleByEmp.get(c.employeeId)?.planId)
        .filter((pid): pid is number => pid != null),
    ),
  );
  const plans = planIds.length > 0 ? await loadPlans(db, planIds) : new Map();
  const baseByUser = planIds.length > 0 ? await computeNetSalesByUser(db, period) : new Map();
  const carryByEmp = planIds.length > 0 ? await loadCarryIn(db, period) : new Map();
  const targetRows =
    planIds.length > 0
      ? await db
          .select({ employeeId: salesTargets.employeeId, targetAmount: salesTargets.targetAmount })
          .from(salesTargets)
          .where(eq(salesTargets.period, period))
      : [];
  const targetByEmp = new Map(targetRows.map((t) => [Number(t.employeeId), money(t.targetAmount)]));

  return candidates.map((c) => {
    let earned = new Decimal(0);
    const elig = c.employeeId > 0 ? eligibleByEmp.get(c.employeeId) : undefined;
    const plan = elig ? plans.get(elig.planId) : undefined;
    if (plan && c.userId > 0) {
      const base = baseByUser.get(c.userId);
      const sales = base?.sales ?? c.dealAmount;
      const returns = base?.returns ?? new Decimal(0);
      const consig = base?.consigDeduction ?? new Decimal(0);
      const carryIn = carryByEmp.get(c.employeeId) ?? new Decimal(0);
      const effectiveAfter = Decimal.max(0, sales.minus(returns).minus(consig).plus(carryIn));
      const effectiveBefore = Decimal.max(0, effectiveAfter.minus(c.dealAmount));
      const target = targetByEmp.get(c.employeeId) ?? null;
      const pctAfter = target && target.gt(0) ? round2(effectiveAfter.div(target).times(100)) : null;
      const pctBefore = target && target.gt(0) ? round2(effectiveBefore.div(target).times(100)) : null;
      const commAfter = applyPlanTier(plan, effectiveAfter, pctAfter).commission;
      const commBefore = applyPlanTier(plan, effectiveBefore, pctBefore).commission;
      earned = Decimal.max(0, round2(commAfter.minus(commBefore)));
    }
    return {
      id: c.celebId,
      employeeId: c.employeeId || c.userId,
      employeeName: c.employeeName,
      employeePhotoUrl: c.photoUrl,
      orderNumber: c.orderNumber,
      dealAmount: toDbMoney(c.dealAmount),
      commissionEarned: toDbMoney(earned),
      celebrationType: "BIG_DEAL" as const,
      timestamp: c.occurredAt.toISOString(),
    };
  });
}
