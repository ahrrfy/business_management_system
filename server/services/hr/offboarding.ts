// تصفية خروج الموظف (offboarding clearance) — تقرير **قراءةٍ فقط** يجمع كل ما يربط الموظّف
// بالنظام قبل أن يترك العمل، من ستّ وحداتٍ مختلفة في استعلامٍ واحد.
//
// المشكلة التي يحلّها (فجوة §٥ في تدقيق ١٧/٧): ذمّة الموظّف موزّعةٌ على وحداتٍ لا تعرف
// بعضها — وردية مفتوحة في الورديات، عهدة أصولٍ في الأصول، سلفةٌ في الموارد البشرية، عمولةٌ
// معتمدةٌ لم تُصرَف في العمولات، عضويّة جهة توصيلٍ تمنحه بوّابة، وجلساتٌ حيّة تمنحه دخولاً.
// من يُنهي خدمته كان عليه تذكّر الستّ يدوياً؛ ونسيانُ واحدةٍ يعني نقداً في درجٍ مفتوح أو
// أصلاً لا يعود أو بوّابةً تبقى مفتوحة لمن غادر.
//
// ثوابت حاكمة:
//   ١) **لا يكتب شيئاً.** التصفية تشخيصٌ لا إجراء؛ كل بندٍ يحمل `resolvePath` يشير للشاشة
//      المخوَّلة بمعالجته (بحوكمتها وSODها). تكرارُ تلك الإجراءات هنا يخلق باباً ثانياً
//      بلا حوكمةٍ مكافئة — وهو ما تتجنّبه هذه الوحدة عمداً.
//   ٢) **BLOCKING مقابل WARNING**: الحاجز ما يترك أثراً مالياً أو مادّياً أو صلاحيةً قائمة؛
//      والتحذير ما يزول بإجراءٍ إداريّ بسيط (إبطال الجلسات).
//   ٣) كل الأموال نصوصٌ عبر decimal.js (§٥) — ممنوع Number/parseFloat على المال.
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import {
  commissionRunLines,
  commissionRuns,
  deliveryParties,
  deliveryPartyMembers,
  employeeAdvances,
  employeeCustody,
  employeePenalties,
  employees,
  fixedAssets,
  shifts,
  userSessions,
} from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import { money, toDbMoney } from "../money";
import type { CompanyBranchScope } from "../companyBranchScope";

export type ClearanceKey =
  | "OPEN_SHIFT"
  | "ASSET_CUSTODY"
  | "EQUIPMENT_CUSTODY"
  | "OUTSTANDING_ADVANCE"
  | "UNAPPLIED_PENALTY"
  | "UNPAID_COMMISSION"
  | "DELIVERY_MEMBERSHIP"
  | "ACTIVE_SESSIONS";

export interface ClearanceItem {
  key: ClearanceKey;
  label: string;
  severity: "BLOCKING" | "WARNING";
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
  /** لا بند حاجز ⇒ يجوز إنهاء الخدمة. التحذيرات لا تمنع. */
  clearedToExit: boolean;
  blockingCount: number;
}

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

/**
 * يجمع ذمّة الموظّف عبر الوحدات الستّ. الموظّف بلا `userId` (سجلّ موارد بشرية بلا حساب
 * دخول) تُتخطّى بنوده المرتبطة بالحساب — لا وردية ولا جلسات ولا عضوية توصيل ولا عمولة.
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
        count: openShifts.length,
        amount: null,
        resolvePath: "/shifts",
        resolveHint: "اغلق الوردية بعد النقد وتسليمه للخزينة قبل انهاء الخدمة.",
        details: openShifts.map(
          (s) => `وردية #${Number(s.id)} — فرع ${Number(s.branchId)} — فتحت ${new Date(s.openedAt).toISOString().slice(0, 16).replace("T", " ")}`,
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
      count: openCustody.length,
      amount: null,
      resolvePath: `/hr/employees/${employeeId}`,
      resolveHint: "استلم كافة الادوات والعهد العينية المسلمة للموظف وسو حالتها قبل انهاء الخدمة.",
      details: openCustody.map(
        (c) => `${c.itemName}${c.itemCode ? ` (${c.itemCode})` : ""}${c.quantity > 1 ? ` — العدد ${c.quantity}` : ""}`,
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
      count: advances.length,
      amount: toDbMoney(total),
      resolvePath: "/hr?tab=advances",
      resolveHint: "تخصم من تسوية نهاية الخدمة او تسدد نقدا ولا تترك معلقة.",
      details: advances.map((a) => `سلفة #${Number(a.id)} — المتبقي ${toDbMoney(money(a.remaining))}`),
    });
  }

  const penaltiesQuery = db
    .select({
      id: employeePenalties.id,
      decisionNumber: employeePenalties.decisionNumber,
      amount: employeePenalties.deductionAmount,
    })
    .from(employeePenalties)
    .where(
      and(
        eq(employeePenalties.employeeId, employeeId),
        eq(employeePenalties.status, "APPROVED"),
        isNull(employeePenalties.payrollRunId),
        gt(employeePenalties.deductionAmount, "0"),
      ),
    );
  const openPenalties = tx ? await penaltiesQuery.for("share") : await penaltiesQuery;
  if (openPenalties.length) {
    const total = openPenalties.reduce((sum, p) => sum.plus(money(p.amount)), money("0"));
    items.push({
      key: "UNAPPLIED_PENALTY",
      label: "عقوبات مالية معتمدة غير مطبقة",
      severity: "BLOCKING",
      count: openPenalties.length,
      amount: toDbMoney(total),
      resolvePath: `/hr/employees/${employeeId}`,
      resolveHint: "طبق استقطاع العقوبة ضمن مسير الرواتب او الغ القرار اداريا قبل انهاء الخدمة.",
      details: openPenalties.map((p) => `قرار ${p.decisionNumber} — ${toDbMoney(money(p.amount))}`),
    });
  }

  const pendingCommQuery = db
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
        eq(commissionRuns.status, "approved"),
        isNull(commissionRuns.payrollRunId),
        gt(commissionRunLines.commissionAmount, "0"),
      ),
    );
  const pending = tx ? await pendingCommQuery.for("share") : await pendingCommQuery;
  if (pending.length) {
    const total = pending.reduce((sum, l) => sum.plus(money(l.amount)), money("0"));
    items.push({
      key: "UNPAID_COMMISSION",
      label: "عمولة معتمدة لم تصرف",
      severity: "BLOCKING",
      count: pending.length,
      amount: toDbMoney(total),
      resolvePath: "/hr?tab=payroll",
      resolveHint: "تصرف ضمن مسير الرواتب قبل اقفال ملف الموظف.",
      details: pending.map((l) => `تشغيلة ${l.period} — ${toDbMoney(money(l.amount))}`),
    });
  }

  if (userId != null) {
    const membershipsQuery = db
      .select({ partyName: deliveryParties.name, role: deliveryPartyMembers.memberRole })
      .from(deliveryPartyMembers)
      .innerJoin(deliveryParties, eq(deliveryParties.id, deliveryPartyMembers.partyId))
      .where(and(eq(deliveryPartyMembers.userId, userId), eq(deliveryPartyMembers.isActive, true)));
    const memberships = tx ? await membershipsQuery.for("share") : await membershipsQuery;
    if (memberships.length) {
      items.push({
        key: "DELIVERY_MEMBERSHIP",
        label: "عضوية جهة توصيل نشطة",
        severity: "BLOCKING",
        count: memberships.length,
        amount: null,
        resolvePath: "/delivery/parties",
        resolveHint: "عطّل عضويّته في الجهة وإلا بقيت بوّابة «توصيلاتي» مفتوحةً له.",
        details: memberships.map((m) => `${m.partyName} — ${m.role}`),
      });
    }
  }

  // ٦) جلسات حيّة — تحذير: تزول بإبطالٍ إداريّ من شاشة المستخدم، ولا تترك أثراً مالياً.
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
        count,
        amount: null,
        resolvePath: "/users",
        resolveHint: "أبطِل جلساته من شاشة المستخدم عند تعطيل الحساب (تعطيل الحساب يكفي عملياً).",
        details: [`${count} جلسة حيّة`],
      });
    }
  }

  const blockingCount = items.filter((i) => i.severity === "BLOCKING").length;
  return {
    employeeId,
    employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
    userId,
    isActive: emp.isActive !== false,
    items,
    clearedToExit: blockingCount === 0,
    blockingCount,
  };
}
