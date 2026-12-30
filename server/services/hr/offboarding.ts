// تصفية خروج الموظف (offboarding clearance) — تقرير **قراءةٍ فقط** يجمع كل ما يربط الموظّف
// بالنظام قبل أن يترك العمل، عبر الوحدات التشغيلية والمالية في استعلامٍ موحّد.
//
// ثوابت حاكمة:
//   ١) **لا يكتب شيئاً.** التصفية تشخيصٌ لا إجراء؛ كل بندٍ يحمل `resolvePath` يشير للشاشة
//      المخوَّلة بمعالجته (بحوكمتها وSODها).
//   ٢) **التصنيف الثلاثي (`classification`)**:
//      - `BLOCKER`: حاجزٌ صلب يمنع الخروج الخام ومخالصة نهاية الخدمة معاً (وردية مفتوحة،
//        عهد أصول/أدوات، عهدة COD أو طرود مفتوحة حتى بعد تعطيل العضوية، مكافأة معتمدة غير مصروفة،
//        طلب سلفة معلّق/معتمد غير مصروف، عمولة معتمدة غير مصروفة، ذمة عميل آجل مطابق للهاتف).
//      - `SETTLED_IN_TERMINATION`: التزامات قابلة للمقاصة الذرّية داخل مخالصة نهاية الخدمة
//        (`OUTSTANDING_ADVANCE` و`UNAPPLIED_PENALTY` بصافيها الحقيقي)، فتمنع الطرد الخام بلا مخالصة
//        لكنّها لا تحجب إتمام مخالصة نهاية الخدمة التي خُلقت أصلاً لتسويتها.
//      - `WARNING`: جلسات حيّة تزول تلقائياً بتعطيل الحساب.
//   ٣) كل الأموال نصوصٌ عبر decimal.js (§٥) — ممنوع Number/parseFloat على المال.
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  commissionRunLines,
  commissionRuns,
  customers,
  deliveryConsignments,
  deliveryParties,
  deliveryPartyMembers,
  employeeAdvances,
  employeeCustody,
  employeeLoanRequests,
  employeePenalties,
  employeeSpotBonuses,
  employees,
  fixedAssets,
  payrollPenaltyAllocations,
  payrollRuns,
  receipts,
  shifts,
  userSessions,
} from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import {
  iraqiMobileLocal,
  normalizeIraqPhoneE164,
  phoneSuffix10,
} from "../../lib/phone";
import { money, toDbMoney } from "../money";
import type { CompanyBranchScope } from "../companyBranchScope";
import {
  getStandaloneDisbursedLinesMap,
  STANDALONE_COMMISSION_DISBURSED_MARKER,
} from "../commissions/disbursement";

export type ClearanceKey =
  | "OPEN_SHIFT"
  | "ASSET_CUSTODY"
  | "EQUIPMENT_CUSTODY"
  | "OUTSTANDING_ADVANCE"
  | "UNAPPLIED_PENALTY"
  | "APPROVED_SPOT_BONUS"
  | "PENDING_LOAN_REQUEST"
  | "UNPAID_COMMISSION"
  | "PENDING_COMMISSION_CLAWBACK"
  | "DELIVERY_COD_BALANCE"
  | "OPEN_DELIVERY_PARCELS"
  | "DELIVERY_MEMBERSHIP"
  | "CUSTOMER_AR_BALANCE"
  | "PENDING_CASH_DROP_CUSTODY"
  | "ACTIVE_SESSIONS";

export type ClearanceClassification =
  | "BLOCKER"
  | "SETTLED_IN_TERMINATION"
  | "WARNING";

export interface ClearanceItem {
  key: ClearanceKey;
  label: string;
  severity: "BLOCKING" | "WARNING";
  classification: ClearanceClassification;
  count: number;
  /** المبلغ المرتبط (نصّ decimal) — `null` لما لا مبلغ له. */
  amount: string | null;
  /** جهة الاتّجاه لمعالجته — الشاشة المخوَّلة بحوكمتها، لا إجراءٌ من هنا. */
  resolvePath: string;
  /** ماذا يفعل المسؤول عملياً. */
  resolveHint: string;
  details: string[];
}

export interface EmployeeClearance {
  employeeId: number;
  employeeName: string;
  userId: number | null;
  isActive: boolean;
  items: ClearanceItem[];
  /** لا بند حاجز ⇒ يجوز إنهاء الخدمة الخام. التحذيرات لا تمنع. */
  clearedToExit: boolean;
  blockingCount: number;
  /** عدد الحواجز الصلبة (`BLOCKER`) التي لا تُقاصّ آلياً داخل المخالصة. */
  hardBlockingCount: number;
  /** عدد البنود القابلة للمقاصة في مخالصة نهاية الخدمة (`SETTLED_IN_TERMINATION`). */
  settledInTerminationCount: number;
  /** `true` حين تخلو الذمة من كل `BLOCKER` صلب فيجوز إتمام مخالصة نهاية الخدمة. */
  clearedForTerminationSettlement: boolean;
}

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

function buildPhoneCandidates(rawPhone: string | null | undefined): {
  exact: string[];
  suffix10: string | null;
} {
  const trimmed = rawPhone?.trim();
  if (!trimmed) return { exact: [], suffix10: null };
  const set = new Set<string>([trimmed]);
  const e164 = normalizeIraqPhoneE164(trimmed);
  if (e164) set.add(e164);
  const local = iraqiMobileLocal(trimmed);
  if (local) set.add(local);
  return {
    exact: Array.from(set).filter((v) => v.length >= 7),
    suffix10: phoneSuffix10(trimmed),
  };
}

/**
 * يجمع ذمّة الموظّف عبر كل الوحدات المرتبطة. الموظّف بلا `userId` تُتخطّى بنوده المرتبطة
 * بحساب المستخدم، بينما تُفحص ذممه في الموارد البشرية والعمولات وهاتفه في حسابات العملاء دائماً.
 */
export async function getEmployeeClearance(
  employeeId: number,
  scope: CompanyBranchScope = { branchId: null },
  tx?: Tx,
  options?: {
    prelockedOpenShifts?: Array<{ id: number; branchId: number; openedAt: Date }>;
    prelockedEmployee?: {
      id: number;
      userId: number | null;
      firstName: string;
      lastName: string;
      isActive: boolean | null;
      phone?: string | null;
    };
  },
): Promise<EmployeeClearance> {
  const db = tx ?? requireDb();
  let emp = options?.prelockedEmployee;
  if (!emp) {
    const empQuery = db
      .select({
        id: employees.id,
        userId: employees.userId,
        firstName: employees.firstName,
        lastName: employees.lastName,
        isActive: employees.isActive,
        phone: employees.phone,
      })
      .from(employees)
      .where(
        scope.branchId == null
          ? eq(employees.id, employeeId)
          : and(eq(employees.id, employeeId), eq(employees.branchId, scope.branchId)),
      )
      .limit(1);
    const [loadedEmp] = tx ? await empQuery.for("share") : await empQuery;
    emp = loadedEmp;
  } else if (emp.phone === undefined) {
    const [phoneRow] = await db
      .select({ phone: employees.phone })
      .from(employees)
      .where(eq(employees.id, employeeId))
      .limit(1);
    emp = { ...emp, phone: phoneRow?.phone ?? null };
  }
  if (!emp) throw new Error("الموظّف غير موجود");

  const userId = emp.userId == null ? null : Number(emp.userId);
  const items: ClearanceItem[] = [];

  if (userId != null) {
    let openShifts: Array<{ id: number; branchId: number; openedAt: Date }>;
    if (options?.prelockedOpenShifts !== undefined) {
      openShifts = options.prelockedOpenShifts;
    } else {
      const shiftsQuery = db
        .select({ id: shifts.id, branchId: shifts.branchId, openedAt: shifts.openedAt })
        .from(shifts)
        .where(and(eq(shifts.userId, userId), eq(shifts.status, "OPEN")));
      openShifts = tx ? await shiftsQuery.for("share") : await shiftsQuery;
    }
    if (openShifts.length) {
      items.push({
        key: "OPEN_SHIFT",
        label: "وردية مفتوحة",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: openShifts.length,
        amount: null,
        resolvePath: "/shifts",
        resolveHint: "اغلق الوردية بعد النقد وتسليمه للخزينة قبل انهاء الخدمة.",
        details: openShifts.map(
          (s) =>
            `وردية #${Number(s.id)} — فرع ${Number(s.branchId)} — فتحت ${new Date(s.openedAt).toISOString().slice(0, 16).replace("T", " ")}`,
        ),
      });
    }
  }

  const custodyQuery = db
    .select({ id: fixedAssets.id, name: fixedAssets.name, code: fixedAssets.code })
    .from(fixedAssets)
    .where(eq(fixedAssets.custodianId, employeeId));
  const custody = tx ? await custodyQuery.for("share") : await custodyQuery;
  if (custody.length) {
    items.push({
      key: "ASSET_CUSTODY",
      label: "عهدة اصول",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: custody.length,
      amount: null,
      resolvePath: "/assets",
      resolveHint: "انقل العهدة لموظف اخر او اعدها اصلا عاما قبل انهاء الخدمة.",
      details: custody.map((a) => `${a.name}${a.code ? ` (${a.code})` : ""}`),
    });
  }

  const openCustodyQuery = db
    .select({
      id: employeeCustody.id,
      itemName: employeeCustody.itemName,
      itemCode: employeeCustody.itemCode,
      quantity: employeeCustody.quantity,
    })
    .from(employeeCustody)
    .where(
      and(
        eq(employeeCustody.employeeId, employeeId),
        eq(employeeCustody.status, "HELD"),
      ),
    );
  const openCustody = tx ? await openCustodyQuery.for("share") : await openCustodyQuery;
  if (openCustody.length) {
    items.push({
      key: "EQUIPMENT_CUSTODY",
      label: "عهد عينية وادوات عمل",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: openCustody.length,
      amount: null,
      resolvePath: `/hr/employees/${employeeId}`,
      resolveHint: "استلم كافة الادوات والعهد العينية المسلمة للموظف وسو حالتها قبل انهاء الخدمة.",
      details: openCustody.map(
        (c) =>
          `${c.itemName}${c.itemCode ? ` (${c.itemCode})` : ""}${c.quantity > 1 ? ` — العدد ${c.quantity}` : ""}`,
      ),
    });
  }

  const advancesQuery = db
    .select({ id: employeeAdvances.id, remaining: employeeAdvances.remaining })
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
        gt(employeeAdvances.remaining, "0"),
      ),
    );
  const advances = tx ? await advancesQuery.for("share") : await advancesQuery;
  if (advances.length) {
    const total = advances.reduce((sum, a) => sum.plus(money(a.remaining)), money("0"));
    items.push({
      key: "OUTSTANDING_ADVANCE",
      label: "سلفة غير مسددة",
      severity: "BLOCKING",
      classification: "SETTLED_IN_TERMINATION",
      count: advances.length,
      amount: toDbMoney(total),
      resolvePath: "/hr?tab=advances",
      resolveHint: "تخصم من تسوية نهاية الخدمة او تسدد نقدا ولا تترك معلقة.",
      details: advances.map((a) => `سلفة #${Number(a.id)} — المتبقي ${toDbMoney(money(a.remaining))}`),
    });
  }

  // صافي العقوبات المعتمدة المتبقي فعلاً = deductionAmount - waivedAmount - (APPLY - REVERSE)
  const penaltiesQuery = db
    .select({
      id: employeePenalties.id,
      decisionNumber: employeePenalties.decisionNumber,
      amount: employeePenalties.deductionAmount,
      waivedAmount: employeePenalties.waivedAmount,
    })
    .from(employeePenalties)
    .where(
      and(
        eq(employeePenalties.employeeId, employeeId),
        eq(employeePenalties.status, "APPROVED"),
        sql`${employeePenalties.penaltyType} <> 'SUSPENSION'`,
        gt(employeePenalties.deductionAmount, "0"),
      ),
    );
  const approvedPenalties = tx ? await penaltiesQuery.for("share") : await penaltiesQuery;
  if (approvedPenalties.length > 0) {
    const penaltyIds = approvedPenalties.map((p) => Number(p.id));
    const allocQuery = db
      .select({
        penaltyId: payrollPenaltyAllocations.penaltyId,
        direction: payrollPenaltyAllocations.direction,
        amount: payrollPenaltyAllocations.amount,
      })
      .from(payrollPenaltyAllocations)
      .where(inArray(payrollPenaltyAllocations.penaltyId, penaltyIds));
    const allocRows = tx ? await allocQuery.for("share") : await allocQuery;
    const allocatedByPenalty = new Map<number, ReturnType<typeof money>>();
    for (const alloc of allocRows) {
      const pid = Number(alloc.penaltyId);
      const prev = allocatedByPenalty.get(pid) ?? money("0");
      const delta = money(alloc.amount);
      allocatedByPenalty.set(
        pid,
        alloc.direction === "REVERSE" ? prev.minus(delta) : prev.plus(delta),
      );
    }
    const remainingPenalties = approvedPenalties
      .map((p) => {
        const deducted = allocatedByPenalty.get(Number(p.id)) ?? money("0");
        const remaining = money(p.amount)
          .minus(money(p.waivedAmount ?? 0))
          .minus(deducted);
        return {
          id: Number(p.id),
          decisionNumber: p.decisionNumber,
          remaining,
        };
      })
      .filter((p) => p.remaining.gt(0));

    if (remainingPenalties.length > 0) {
      const total = remainingPenalties.reduce(
        (sum, p) => sum.plus(p.remaining),
        money("0"),
      );
      items.push({
        key: "UNAPPLIED_PENALTY",
        label: "عقوبات مالية معتمدة غير مطبقة",
        severity: "BLOCKING",
        classification: "SETTLED_IN_TERMINATION",
        count: remainingPenalties.length,
        amount: toDbMoney(total),
        resolvePath: `/hr/employees/${employeeId}`,
        resolveHint: "يقاص الصافي المتبقي في تسوية نهاية الخدمة او يطبق ضمن مسير الرواتب قبل الاقفال.",
        details: remainingPenalties.map(
          (p) => `قرار ${p.decisionNumber} — المتبقي ${toDbMoney(p.remaining)}`,
        ),
      });
    }
  }

  // مكافآت فورية معتمدة لم تُصرف بعد (APPROVED) — باستثناء الملتقطة فعلياً داخل مسيّر رواتب معتمد أو مصروف
  const spotBonusesQuery = db
    .select({
      id: employeeSpotBonuses.id,
      amount: employeeSpotBonuses.amount,
      reason: employeeSpotBonuses.reason,
      disbursementType: employeeSpotBonuses.disbursementType,
      payrollRunStatus: payrollRuns.status,
    })
    .from(employeeSpotBonuses)
    .leftJoin(payrollRuns, eq(payrollRuns.id, employeeSpotBonuses.payrollRunId))
    .where(
      and(
        eq(employeeSpotBonuses.employeeId, employeeId),
        eq(employeeSpotBonuses.status, "APPROVED"),
        gt(employeeSpotBonuses.amount, "0"),
      ),
    );
  const rawSpotBonuses = tx
    ? await spotBonusesQuery.for("share")
    : await spotBonusesQuery;
  const unpaidSpotBonuses = rawSpotBonuses.filter(
    (b) =>
      !(
        b.disbursementType === "PAYROLL_ADDITION" &&
        (b.payrollRunStatus === "approved" || b.payrollRunStatus === "paid")
      ),
  );
  if (unpaidSpotBonuses.length > 0) {
    const total = unpaidSpotBonuses.reduce(
      (sum, b) => sum.plus(money(b.amount)),
      money("0"),
    );
    items.push({
      key: "APPROVED_SPOT_BONUS",
      label: "مكافاة فورية معتمدة لم تصرف",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: unpaidSpotBonuses.length,
      amount: toDbMoney(total),
      resolvePath: `/hr/employees/${employeeId}`,
      resolveHint: "اصرف المكافاة المعتمدة او ادرجها في التسوية او الغها رسميا قبل انهاء الخدمة.",
      details: unpaidSpotBonuses.map(
        (b) => `مكافأة #${Number(b.id)} (${b.reason}) — ${toDbMoney(money(b.amount))}`,
      ),
    });
  }

  // طلبات سلف معلّقة أو معتمدة لم تُحسم بالصرف أو الإلغاء
  const loanReqQuery = db
    .select({
      id: employeeLoanRequests.id,
      amount: employeeLoanRequests.amount,
      status: employeeLoanRequests.status,
    })
    .from(employeeLoanRequests)
    .where(
      and(
        eq(employeeLoanRequests.employeeId, employeeId),
        inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
      ),
    );
  const openLoanRequests = tx ? await loanReqQuery.for("share") : await loanReqQuery;
  if (openLoanRequests.length > 0) {
    const total = openLoanRequests.reduce(
      (sum, lr) => sum.plus(money(lr.amount)),
      money("0"),
    );
    items.push({
      key: "PENDING_LOAN_REQUEST",
      label: "طلب سلفة معلق او معتمد بانتظار الحسم",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: openLoanRequests.length,
      amount: toDbMoney(total),
      resolvePath: "/hr?tab=advances",
      resolveHint: "الغ طلب السلفة غير المصروف او احسم مساره قبل انهاء خدمة الموظف.",
      details: openLoanRequests.map(
        (lr) => `طلب #${Number(lr.id)} (${lr.status}) — ${toDbMoney(money(lr.amount))}`,
      ),
    });
  }

  const pendingCommQuery = db
    .select({
      lineId: commissionRunLines.id,
      runId: commissionRuns.id,
      period: commissionRuns.period,
      notes: commissionRuns.notes,
      amount: commissionRunLines.commissionAmount,
    })
    .from(commissionRunLines)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
    .where(
      and(
        eq(commissionRunLines.employeeId, employeeId),
        eq(commissionRuns.status, "approved"),
        isNull(commissionRuns.payrollRunId),
        gt(commissionRunLines.commissionAmount, "0"),
      ),
    );
  const rawPending = tx ? await pendingCommQuery.for("share") : await pendingCommQuery;
  const pending: typeof rawPending = [];
  for (const row of rawPending) {
    if (String(row.notes ?? "").includes(STANDALONE_COMMISSION_DISBURSED_MARKER)) {
      continue;
    }
    const paidMap = await getStandaloneDisbursedLinesMap(db, Number(row.runId));
    if (paidMap.has(Number(row.lineId))) continue;
    pending.push(row);
  }
  if (pending.length) {
    const total = pending.reduce((sum, l) => sum.plus(money(l.amount)), money("0"));
    items.push({
      key: "UNPAID_COMMISSION",
      label: "عمولة معتمدة لم تصرف",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: pending.length,
      amount: toDbMoney(total),
      resolvePath: "/hr?tab=payroll",
      resolveHint: "تصرف ضمن مسير الرواتب قبل اقفال ملف الموظف.",
      details: pending.map((l) => `تشغيلة ${l.period} — ${toDbMoney(money(l.amount))}`),
    });
  }

  // استردادات عمولة عكسية (سالبة) في تشغيلات مسودة لم تُعتمد بعد — يجب اعتمادها لتحويلها لذمة مقاصة قبل الخروج
  const draftClawbackQuery = db
    .select({
      runId: commissionRuns.id,
      period: commissionRuns.period,
      amount: commissionRunLines.commissionAmount,
    })
    .from(commissionRunLines)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunLines.runId))
    .where(
      and(
        eq(commissionRunLines.employeeId, employeeId),
        eq(commissionRuns.status, "draft"),
        sql`${commissionRunLines.commissionAmount} < 0`,
      ),
    );
  const draftClawbacks = tx ? await draftClawbackQuery.for("share") : await draftClawbackQuery;
  if (draftClawbacks.length > 0) {
    const total = draftClawbacks.reduce((sum, l) => sum.plus(money(l.amount).abs()), money("0"));
    items.push({
      key: "PENDING_COMMISSION_CLAWBACK",
      label: "استرداد عمولة عكسي في مسودة لم يعتمد بعد",
      severity: "BLOCKING",
      classification: "BLOCKER",
      count: draftClawbacks.length,
      amount: toDbMoney(total),
      resolvePath: "/commissions?tab=runs",
      resolveHint: "اعتمد تشغيلة العمولات لتحويل الاسترداد العكسي الى ذمة مقاصة في نهاية الخدمة قبل انهاء خدمة الموظف.",
      details: draftClawbacks.map((l) => `مسودة ${l.period} — استرداد ${toDbMoney(money(l.amount).abs())}`),
    });
  }

  if (userId != null) {
    // IL-06: نجمع كل جهات التوصيل المرتبطة بالمستخدم سواء عبر deliveryParties.userId أو
    // عبر deliveryPartyMembers **حتى لو عُطّلت العضوية أو الجهة (`isActive = false`)**،
    // مع قصر تحميل رصيد الجهة (`currentBalance`) وطرود الجهة بالـ `partyId` على جهات
    // المندوب الفردي (`partyType === "INDIVIDUAL"`) حتى لا يُحمّل سائق في شركة توصيل
    // متعددة السائقين (`COMPANY`) رصيد الشركة أو طرود سائقين آخرين (بينما تظل الطرود
    // المسندة لشخصه `assignedUserId === userId` محجوبةً دائماً أياً كان نوع الجهة).
    const allMemberPartiesQuery = db
      .select({
        partyId: deliveryParties.id,
        partyType: deliveryParties.partyType,
        partyName: deliveryParties.name,
        currentBalance: deliveryParties.currentBalance,
        partyIsActive: deliveryParties.isActive,
        memberRole: deliveryPartyMembers.memberRole,
        memberIsActive: deliveryPartyMembers.isActive,
      })
      .from(deliveryPartyMembers)
      .innerJoin(deliveryParties, eq(deliveryParties.id, deliveryPartyMembers.partyId))
      .where(eq(deliveryPartyMembers.userId, userId));
    const directPartiesQuery = db
      .select({
        partyId: deliveryParties.id,
        partyType: deliveryParties.partyType,
        partyName: deliveryParties.name,
        currentBalance: deliveryParties.currentBalance,
        partyIsActive: deliveryParties.isActive,
      })
      .from(deliveryParties)
      .where(eq(deliveryParties.userId, userId));

    const [memberParties, directParties] = await Promise.all([
      tx ? allMemberPartiesQuery.for("share") : allMemberPartiesQuery,
      tx ? directPartiesQuery.for("share") : directPartiesQuery,
    ]);

    const individualPartiesById = new Map<
      number,
      { id: number; name: string; currentBalance: string }
    >();
    for (const mp of memberParties) {
      if (mp.partyType !== "INDIVIDUAL") continue;
      individualPartiesById.set(Number(mp.partyId), {
        id: Number(mp.partyId),
        name: mp.partyName,
        currentBalance: mp.currentBalance,
      });
    }
    for (const dp of directParties) {
      if (dp.partyType !== "INDIVIDUAL") continue;
      individualPartiesById.set(Number(dp.partyId), {
        id: Number(dp.partyId),
        name: dp.partyName,
        currentBalance: dp.currentBalance,
      });
    }

    const codParties = Array.from(individualPartiesById.values()).filter((p) =>
      money(p.currentBalance).gt(0),
    );
    if (codParties.length > 0) {
      const totalCod = codParties.reduce(
        (sum, p) => sum.plus(money(p.currentBalance)),
        money("0"),
      );
      items.push({
        key: "DELIVERY_COD_BALANCE",
        label: "عهدة تحصيل توصيل (COD) غير موردة",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: codParties.length,
        amount: toDbMoney(totalCod),
        resolvePath: "/delivery/remittances",
        resolveHint: "ورد عهدة التحصيل النقدية او سو العجز رسميا قبل انهاء الخدمة حتى لو عطلت عضوية المندوب.",
        details: codParties.map(
          (p) => `${p.name} — الرصيد القائم ${toDbMoney(money(p.currentBalance))}`,
        ),
      });
    }

    const individualPartyIds = Array.from(individualPartiesById.keys());
    const parcelOwnerPredicate =
      individualPartyIds.length > 0
        ? or(
            eq(deliveryConsignments.assignedUserId, userId),
            inArray(deliveryConsignments.partyId, individualPartyIds),
          )
        : eq(deliveryConsignments.assignedUserId, userId);

    const openParcelsQuery = db
      .select({
        id: deliveryConsignments.id,
        consignmentNumber: deliveryConsignments.consignmentNumber,
        codAmount: deliveryConsignments.codAmount,
        collectedAmount: deliveryConsignments.collectedAmount,
        counterSettledAmount: deliveryConsignments.counterSettledAmount,
        parcelStatus: deliveryConsignments.parcelStatus,
        moneyStatus: deliveryConsignments.moneyStatus,
        status: deliveryConsignments.status,
      })
      .from(deliveryConsignments)
      .where(
        and(
          parcelOwnerPredicate,
          or(
            inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
            inArray(deliveryConsignments.moneyStatus, ["UNSETTLED", "PARTIAL"]),
          ),
          sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED', 'WRITTEN_OFF')`,
        ),
      );
    const openParcels = tx ? await openParcelsQuery.for("share") : await openParcelsQuery;
    if (openParcels.length > 0) {
      const totalOpenParcelCod = openParcels.reduce((sum, cn) => {
        const unset = money(cn.codAmount)
          .minus(money(cn.collectedAmount ?? 0))
          .minus(money(cn.counterSettledAmount ?? 0));
        return unset.gt(0) ? sum.plus(unset) : sum;
      }, money("0"));
      items.push({
        key: "OPEN_DELIVERY_PARCELS",
        label: "طرود وارساليات توصيل مفتوحة غير مسواة",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: openParcels.length,
        amount: totalOpenParcelCod.gt(0) ? toDbMoney(totalOpenParcelCod) : null,
        resolvePath: "/delivery/consignments",
        resolveHint: "استلم الطرود المرتجعة او رحل تحصيلها المالي بالكامل قبل انهاء الخدمة.",
        details: openParcels.map((cn) => {
          const parcelLabel: Record<string, string> = {
            PREPARING: "قيد التجهيز",
            DISPATCHED: "خرج مع المندوب",
            OUT_FOR_DELIVERY: "في طريق التسليم",
            DELIVERED: "مُسلَّم",
            RETURNED: "مرتجع",
            FAILED: "تعذّر التسليم",
            CANCELLED: "ملغى",
          };
          const moneyLabel: Record<string, string> = {
            UNPAID: "غير محصّل",
            PARTIAL: "تحصيل جزئي",
            COLLECTED: "محصّل عند المندوب",
            REMITTED: "مُسلَّم للمكتبة",
            WRITTEN_OFF: "مشطوب",
            NOT_APPLICABLE: "لا ينطبق",
          };
          return `${cn.consignmentNumber} — حالة الطرد: ${parcelLabel[cn.parcelStatus] ?? cn.parcelStatus} (${moneyLabel[cn.moneyStatus] ?? cn.moneyStatus})`;
        }),
      });
    }

    const activeMemberships = memberParties.filter((m) => m.memberIsActive);
    if (activeMemberships.length) {
      items.push({
        key: "DELIVERY_MEMBERSHIP",
        label: "عضوية جهة توصيل نشطة",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: activeMemberships.length,
        amount: null,
        resolvePath: "/delivery/parties",
        resolveHint: "عطّل عضويّته في الجهة وإلا بقيت بوّابة «توصيلاتي» مفتوحةً له.",
        details: activeMemberships.map((m) => {
          const roleLabel: Record<string, string> = {
            OWNER: "مالك/مدير الجهة",
            DISPATCHER: "منسّق إرسال",
            COURIER: "مندوب توصيل",
            DRIVER: "سائق",
            ACCOUNTANT: "محاسب الجهة",
          };
          return `${m.partyName} — ${roleLabel[m.memberRole] ?? m.memberRole}`;
        }),
      });
    }
  }

  // ذمة عميل آجل مطابقة لرقم هاتف الموظف (بأي صيغة محلية أو دولية +964)
  const phoneLookup = buildPhoneCandidates(emp.phone);
  if (phoneLookup.exact.length > 0 || phoneLookup.suffix10 != null) {
    const phoneOrParts = [];
    if (phoneLookup.exact.length > 0) {
      phoneOrParts.push(
        inArray(customers.phone, phoneLookup.exact),
        inArray(customers.phone2, phoneLookup.exact),
        inArray(customers.phone3, phoneLookup.exact),
        inArray(customers.whatsapp, phoneLookup.exact),
      );
    }
    if (phoneLookup.suffix10 != null) {
      const likeSuffix = `%${phoneLookup.suffix10}`;
      phoneOrParts.push(
        sql`${customers.phone} LIKE ${likeSuffix}`,
        sql`${customers.phone2} LIKE ${likeSuffix}`,
        sql`${customers.phone3} LIKE ${likeSuffix}`,
        sql`${customers.whatsapp} LIKE ${likeSuffix}`,
      );
    }
    const custQuery = db
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        phone2: customers.phone2,
        phone3: customers.phone3,
        whatsapp: customers.whatsapp,
        currentBalance: customers.currentBalance,
      })
      .from(customers)
      .where(
        and(
          isNull(customers.deletedAt),
          gt(customers.currentBalance, "0"),
          or(...phoneOrParts),
        ),
      );
    const candidateCustomers = tx ? await custQuery.for("share") : await custQuery;
    const matchedCustomers = candidateCustomers.filter((c) => {
      if (phoneLookup.suffix10 == null) return true;
      return [c.phone, c.phone2, c.phone3, c.whatsapp].some(
        (p) => phoneSuffix10(p) === phoneLookup.suffix10,
      );
    });
    if (matchedCustomers.length > 0) {
      const totalAr = matchedCustomers.reduce(
        (sum, c) => sum.plus(money(c.currentBalance)),
        money("0"),
      );
      items.push({
        key: "CUSTOMER_AR_BALANCE",
        label: "ذمة حساب عميل اجل مرتبط بهاتف الموظف",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: matchedCustomers.length,
        amount: toDbMoney(totalAr),
        resolvePath: "/customers",
        resolveHint: "حصل او سو ذمة حساب العميل المرتبط برقم هاتف الموظف قبل انهاء الخدمة.",
        details: matchedCustomers.map(
          (c) => `${c.name} (#${Number(c.id)}) — ${toDbMoney(money(c.currentBalance))}`,
        ),
      });
    }
  }

  // T1 (PR #5): عهد سحوبات نقدية معلّقة (CD-*) مسجّلة على الموظف كمسلّم أو مستلم
  if (userId != null) {
    const pendingDrops = await db
      .select({
        id: receipts.id,
        referenceNumber: receipts.referenceNumber,
        amount: receipts.amount,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.direction, "IN"),
          eq(receipts.cashBucket, "TREASURY"),
          eq(receipts.status, "PENDING"),
          sql`${receipts.referenceNumber} LIKE 'CD-%'`,
          or(
            eq(receipts.createdBy, userId),
            sql`EXISTS (
              SELECT 1 FROM receipts ro
              WHERE ro.branchId = ${receipts.branchId}
                AND ro.referenceNumber = ${receipts.referenceNumber}
                AND ro.direction = 'OUT'
                AND ro.cashBucket = 'DRAWER'
                AND ro.createdBy = ${userId}
            )`,
          ),
        ),
      );
    if (pendingDrops.length > 0) {
      const totalDropAmt = pendingDrops.reduce(
        (sum, r) => sum.plus(money(r.amount)),
        money("0"),
      );
      items.push({
        key: "PENDING_CASH_DROP_CUSTODY",
        label: "عهد سحوبات نقدية معلّقة (CD-*)",
        severity: "BLOCKING",
        classification: "BLOCKER",
        count: pendingDrops.length,
        amount: toDbMoney(totalDropAmt),
        resolvePath: "/treasury",
        resolveHint:
          "اقبل السحوبات المعلّقة في الخزينة أو ألغِها قبل إنهاء خدمة الموظف حتى لا يتعطّل إغلاق اليوم النقدي للفرع.",
        details: pendingDrops.map(
          (r) =>
            `${r.referenceNumber ?? `#${r.id}`} — ${toDbMoney(money(r.amount))} د.ع`,
        ),
      });
    }
  }

  // جلسات حيّة — تحذير: تزول بإبطالٍ إداريّ من شاشة المستخدم، ولا تترك أثراً مالياً.
  if (userId != null) {
    const [live] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(userSessions)
      .where(
        and(
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, sql`NOW()`),
        ),
      );
    const count = Number(live?.n ?? 0);
    if (count > 0) {
      items.push({
        key: "ACTIVE_SESSIONS",
        label: "جلسات دخول نشطة",
        severity: "WARNING",
        classification: "WARNING",
        count,
        amount: null,
        resolvePath: "/users",
        resolveHint: "أبطِل جلساته من شاشة المستخدم عند تعطيل الحساب (تعطيل الحساب يكفي عملياً).",
        details: [`${count} جلسة حيّة`],
      });
    }
  }

  const blockingCount = items.filter((i) => i.severity === "BLOCKING").length;
  const hardBlockingCount = items.filter(
    (i) => i.classification === "BLOCKER",
  ).length;
  const settledInTerminationCount = items.filter(
    (i) => i.classification === "SETTLED_IN_TERMINATION",
  ).length;
  return {
    employeeId,
    employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
    userId,
    isActive: emp.isActive !== false,
    items,
    clearedToExit: blockingCount === 0,
    blockingCount,
    hardBlockingCount,
    settledInTerminationCount,
    clearedForTerminationSettlement: hardBlockingCount === 0,
  };
}
