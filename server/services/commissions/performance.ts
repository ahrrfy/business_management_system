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
import { and, desc, eq, inArray, gte, ne, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { fullEmployeeName } from "@shared/hr";
import {
  branches,
  commissionRunLines,
  commissionRuns,
  digitalSaleDetails,
  employees,
  invoiceItems,
  invoices,
  onlineOrders,
  products,
  productVariants,
  salesTargets,
  users,
} from "../../../drizzle/schema";
import { money, round2, toDbMoney } from "../money";
import { requireDb } from "../tx";
import { computeNetSalesByUser } from "./base";
import {
  applyPlanTier,
  evaluateEmployeeCommission,
  loadCarryIn,
  loadCarryInWithBasis,
  loadEligible,
  loadPlans,
} from "./engine";
import { assertPeriod, currentPeriodUTC, prevPeriod } from "./period";
import type { PlanBasis } from "./plans";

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
  const targetRows = await db
    .select({ employeeId: salesTargets.employeeId, targetAmount: salesTargets.targetAmount })
    .from(salesTargets)
    .where(eq(salesTargets.period, p));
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
    const evalRes = evaluateEmployeeCommission({
      plan,
      base,
      carrySnapshot: carryByEmployee.get(e.employeeId),
      target: targetByEmployee.get(e.employeeId) ?? null,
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

export interface MyStatusResult {
  period: string;
  employeeName: string;
  photoUrl?: string | null;
  planName: string | null;
  tierMode: "TARGET_PCT" | "AMOUNT_SLAB" | null;
  sales: string;
  returns: string;
  /** حصص بضاعة الأمانة المستثناة من الوعاء (0 إن لا شيء) — القرار ٤: العمولة على الهامش فقط. */
  consignDeduction: string;
  carryIn: string;
  effectiveBase: string;
  target: string | null;
  achievementPct: string | null;
  /** تقديري من الأرقام الحيّة — الصرف الفعلي من تشغيلة معتمدة فقط. */
  projectedCommission: string;
  /** سطر التشغيلة الفعلي لهذا الشهر إن احتُسب (مسودة/معتمدة). */
  settled: { commissionAmount: string; status: "draft" | "approved" } | null;
  /** آخر ٣ أشهر سابقة من التشغيلات (الأحدث أولاً). */
  history: { period: string; effectiveBase: string; commissionAmount: string; status: "draft" | "approved" }[];
}

/** «أدائي» — الهوية من userId حصراً؛ null = لا موظف مرتبط أو لا خطة له (البطاقة تختفي). */
export async function getMyStatus(userId: number, period?: string): Promise<MyStatusResult | null> {
  const p = period ? assertPeriod(period) : currentPeriodUTC();
  const db = requireDb();

  const [emp] = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      photoUrl: employees.photoUrl,
    })
    .from(employees)
    .where(eq(employees.userId, userId))
    .limit(1);
  if (!emp) return null;
  const employeeId = Number(emp.id);

  const eligible = await loadEligible(db, p);
  const mine = eligible.find((e) => e.employeeId === employeeId) ?? null;
  const [targetRow] = await db
    .select({ targetAmount: salesTargets.targetAmount })
    .from(salesTargets)
    .where(and(eq(salesTargets.employeeId, employeeId), eq(salesTargets.period, p)))
    .limit(1);
  const target = targetRow ? money(targetRow.targetAmount) : null;
  if (!mine && !target) return null; // لا خطة ولا هدف — لا شيء يُعرض.

  const baseByUser = await computeNetSalesByUser(db, p, undefined, userId);
  const base = baseByUser.get(userId);
  const carrySnapshot = (await loadCarryInWithBasis(db, p, employeeId)).get(employeeId);

  let planName: string | null = null;
  let tierMode: MyStatusResult["tierMode"] = null;
  let sales = base?.sales ?? new Decimal(0);
  let returns = base?.returns ?? new Decimal(0);
  let consigDeduction = Decimal.max(
    0,
    round2((base?.consigDeduction ?? new Decimal(0)).minus(base?.consigReturnReversal ?? new Decimal(0))),
  );
  let carryIn = carrySnapshot?.carryOut ?? new Decimal(0);
  let effectiveBase = Decimal.max(
    0,
    sales.minus(returns).minus(consigDeduction).minus(base?.badDebtWriteOffs ?? new Decimal(0)).plus(carryIn),
  );
  let achievementPct = target && target.gt(0) ? round2(effectiveBase.div(target).times(100)) : null;
  let projected = new Decimal(0);
  if (mine) {
    const plans = await loadPlans(db, [mine.planId]);
    const plan = plans.get(mine.planId)!;
    const evalRes = evaluateEmployeeCommission({
      plan,
      base,
      carrySnapshot,
      target,
    });
    planName = plan.name;
    tierMode = plan.tierMode;
    sales = evalRes.basisDisplaySales;
    returns = evalRes.basisDisplayReturns;
    consigDeduction = evalRes.netConsigDeduction;
    carryIn = evalRes.carryIn;
    effectiveBase = evalRes.effectiveBase;
    achievementPct = evalRes.achievementPct;
    projected = evalRes.totalLineCommission;
  }

  const lineRows = await db
    .select({
      period: commissionRuns.period,
      status: commissionRuns.status,
      effectiveBase: commissionRunLines.effectiveBase,
      commissionAmount: commissionRunLines.commissionAmount,
    })
    .from(commissionRunLines)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
    .where(eq(commissionRunLines.employeeId, employeeId))
    .orderBy(desc(commissionRuns.period))
    .limit(4);

  const settledRow = lineRows.find((l) => l.period === p) ?? null;
  const history = lineRows
    .filter((l) => l.period < p)
    .slice(0, 3)
    .map((l) => ({
      period: l.period,
      effectiveBase: l.effectiveBase,
      commissionAmount: l.commissionAmount,
      status: l.status,
    }));

  return {
    period: p,
    employeeName: fullEmployeeName(emp),
    photoUrl: emp.photoUrl ?? null,
    planName,
    tierMode,
    sales: toDbMoney(sales),
    returns: toDbMoney(returns),
    consignDeduction: toDbMoney(consigDeduction),
    carryIn: toDbMoney(carryIn),
    effectiveBase: toDbMoney(effectiveBase),
    target: target ? toDbMoney(target) : null,
    achievementPct: achievementPct ? achievementPct.toFixed(2) : null,
    projectedCommission: toDbMoney(projected),
    settled: settledRow ? { commissionAmount: settledRow.commissionAmount, status: settledRow.status } : null,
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

  const period = currentPeriodUTC();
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
